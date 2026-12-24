import { HttpException } from '@nestjs/common';
import { isAxiosError } from 'axios';
import type {
  Breadcrumb,
  Event,
  EventHint,
  SpanJSON,
  TransactionEvent,
} from '@sentry/core';

const REDACTED_VALUE = '[REDACTED]';
const CIRCULAR_VALUE = '[Circular]';
const SENSITIVE_QUERY_PARAMETER =
  /\b(api_key|apikey|key|token|access_token|auth|authorization)=([^&#\s]+)/gi;
// 소셜 로그인 callback의 일회용 값. 오류 메시지의 code=...와 구분하려고 query 위치만 본다.
const OAUTH_QUERY_PARAMETER = /(^|[?&])(code|state)=([^&#\s]+)/gi;
const BEARER_TOKEN = /\b(Bearer)\s+[^,;\s]+/gi;
const SENSITIVE_FIELD_NAMES = new Set([
  'authorization',
  'cookie',
  'password',
  'proxyauthorization',
  'secret',
  'setcookie',
]);
const SENSITIVE_PARAMETER_NAMES = new Set([
  'accesstoken',
  'apikey',
  'auth',
  'authorization',
  'code',
  'key',
  'state',
  'token',
]);
const PARAMETER_CONTAINER_NAMES = new Set([
  'httpquery',
  'params',
  'query',
  'querystring',
  'searchparams',
]);

const EXPECTED_NOT_FOUND_PATHS = [
  /^\/api\/contents\/(?:movie|tv)\/(?:\d+|:tmdbId|\[tmdbId\])\/?$/,
  /^\/api\/contents\/person\/(?:\d+|:personId|\[personId\])(?:\/credits)?\/?$/,
];

const TMDB_API_HOST = 'api.themoviedb.org';
export const TRANSIENT_ERROR_SAMPLE_RATE = 0.1;

function normalizeFieldName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// SDK는 cookie header를 http.request.header.cookie.<이름>처럼 cookie별 key로 싣는다.
const COOKIE_KEY_SEGMENTS = new Set(['cookie', 'setcookie']);

function isSensitiveFieldName(value: string): boolean {
  const normalized = normalizeFieldName(value);
  if (SENSITIVE_FIELD_NAMES.has(normalized)) {
    return true;
  }

  // cookie 이름이 마지막 조각이 되므로 중간 조각까지 본다.
  if (
    value
      .split('.')
      .some((segment) => COOKIE_KEY_SEGMENTS.has(normalizeFieldName(segment)))
  ) {
    return true;
  }

  const segments = value.toLowerCase().split(/[._-]/);
  const lastSegment = segments.at(-1);
  return lastSegment ? SENSITIVE_FIELD_NAMES.has(lastSegment) : false;
}

function isParameterContainer(value: string): boolean {
  return PARAMETER_CONTAINER_NAMES.has(normalizeFieldName(value));
}

function isSensitiveValueContainer(value: string): boolean {
  return normalizeFieldName(value) === 'cookies';
}

function redactSensitiveString(value: string): string {
  return value
    .replace(SENSITIVE_QUERY_PARAMETER, '$1=[REDACTED]')
    .replace(OAUTH_QUERY_PARAMETER, '$1$2=[REDACTED]')
    .replace(BEARER_TOKEN, '$1 [REDACTED]');
}

function isPlainObject(value: object): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function sanitizeSentryValue(
  value: unknown,
  fieldName?: string,
  inParameterContainer = false,
  redactValue = false,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (redactValue) {
    return REDACTED_VALUE;
  }

  if (
    fieldName &&
    (isSensitiveFieldName(fieldName) ||
      (inParameterContainer &&
        SENSITIVE_PARAMETER_NAMES.has(normalizeFieldName(fieldName))))
  ) {
    return REDACTED_VALUE;
  }

  if (typeof value === 'string') {
    return redactSensitiveString(value);
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      return CIRCULAR_VALUE;
    }
    ancestors.add(value);
    const parameterContainer =
      inParameterContainer || isParameterContainer(fieldName ?? '');
    try {
      return (value as unknown[]).map((item) => {
        if (
          parameterContainer &&
          Array.isArray(item) &&
          typeof item[0] === 'string' &&
          SENSITIVE_PARAMETER_NAMES.has(normalizeFieldName(item[0]))
        ) {
          return item.map((tupleValue, index) =>
            index === 1
              ? REDACTED_VALUE
              : sanitizeSentryValue(
                  tupleValue,
                  undefined,
                  false,
                  false,
                  ancestors,
                ),
          );
        }

        return sanitizeSentryValue(
          item,
          undefined,
          parameterContainer,
          isSensitiveValueContainer(fieldName ?? ''),
          ancestors,
        );
      });
    } finally {
      ancestors.delete(value);
    }
  }

  if (typeof value !== 'object' || value === null || !isPlainObject(value)) {
    return value;
  }

  if (ancestors.has(value)) {
    return CIRCULAR_VALUE;
  }
  ancestors.add(value);

  try {
    const sanitizedEntries = Object.entries(value).map(([key, entryValue]) => [
      key,
      sanitizeSentryValue(
        entryValue,
        key,
        inParameterContainer || isParameterContainer(fieldName ?? ''),
        isSensitiveValueContainer(fieldName ?? ''),
        ancestors,
      ),
    ]);

    return Object.fromEntries(sanitizedEntries);
  } finally {
    ancestors.delete(value);
  }
}

export function sanitizeSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return sanitizeSentryValue(breadcrumb) as Breadcrumb;
}

export function sanitizeSentryTransaction(
  event: TransactionEvent,
): TransactionEvent {
  return sanitizeSentryValue(event) as TransactionEvent;
}

export function sanitizeSentrySpan(span: SpanJSON): SpanJSON {
  return sanitizeSentryValue(span) as SpanJSON;
}

function normalizePath(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const withoutMethod = value.replace(
    /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/i,
    '',
  );

  try {
    return new URL(withoutMethod, 'https://filmott.local').pathname;
  } catch {
    const pathStart = withoutMethod.indexOf('/');
    if (pathStart === -1) {
      return undefined;
    }

    return withoutMethod.slice(pathStart).split(/[?#]/)[0];
  }
}

function getEventPaths(event: Event): string[] {
  return [
    normalizePath(event.request?.url),
    normalizePath(event.transaction),
  ].filter((path): path is string => path !== undefined);
}

function isExpectedNotFoundPath(event: Event): boolean {
  const paths = getEventPaths(event);
  return paths.some((path) =>
    EXPECTED_NOT_FOUND_PATHS.some((pattern) => pattern.test(path)),
  );
}

function getStatusCode(hint: EventHint): number | undefined {
  const originalException = hint.originalException;

  if (originalException instanceof HttpException) {
    return originalException.getStatus();
  }

  if (isAxiosError(originalException)) {
    return originalException.response?.status;
  }

  return undefined;
}

function isTransientTmdbError(error: unknown): boolean {
  if (!isAxiosError(error) || !error.config?.baseURL?.includes(TMDB_API_HOST)) {
    return false;
  }

  const status = error.response?.status;
  return status === undefined || status === 429 || status >= 500;
}

export function filterSentryEvent<T extends Event>(
  event: T,
  hint: EventHint,
): T | null {
  if (getStatusCode(hint) === 404 && isExpectedNotFoundPath(event)) {
    return null;
  }

  if (isTransientTmdbError(hint.originalException)) {
    if (Math.random() >= TRANSIENT_ERROR_SAMPLE_RATE) return null;
    // 표본이므로 Sentry의 건수를 실제 발생 수로 읽지 않게 표시한다.
    event.tags = {
      ...event.tags,
      sample_rate: String(TRANSIENT_ERROR_SAMPLE_RATE),
    };
  }

  return sanitizeSentryValue(event) as T;
}
