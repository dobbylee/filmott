import type { Breadcrumb, Event } from '@sentry/core';

// backend/src/common/sentry-filter.ts의 정제 규칙과 같게 유지한다.
// frontend 이미지는 frontend 디렉터리만 빌드하므로 backend 코드를 직접 가져오지 못한다.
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

function normalizeFieldName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// SDK는 cookie header를 cookie별 key(http.request.header.cookie.<이름>)로 나눠 싣는다.
const COOKIE_KEY_SEGMENTS = new Set(['cookie', 'setcookie']);

function isSensitiveFieldName(value: string): boolean {
  if (SENSITIVE_FIELD_NAMES.has(normalizeFieldName(value))) {
    return true;
  }

  // cookie 이름이 마지막 조각이 되므로 중간 조각까지 본다.
  if (value.split('.').some((segment) => COOKIE_KEY_SEGMENTS.has(normalizeFieldName(segment)))) {
    return true;
  }

  const lastSegment = value.toLowerCase().split(/[._-]/).at(-1);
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
              : sanitizeSentryValue(tupleValue, undefined, false, false, ancestors),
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
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [
        key,
        sanitizeSentryValue(
          entryValue,
          key,
          inParameterContainer || isParameterContainer(fieldName ?? ''),
          isSensitiveValueContainer(fieldName ?? ''),
          ancestors,
        ),
      ]),
    );
  } finally {
    ancestors.delete(value);
  }
}

export function sanitizeSentryEvent<T extends Event>(event: T): T {
  return sanitizeSentryValue(event) as T;
}

export function sanitizeSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  return sanitizeSentryValue(breadcrumb) as Breadcrumb;
}
