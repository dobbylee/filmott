import type { Event, EventHint } from '@sentry/core';

export const TRANSIENT_ERROR_SAMPLE_RATE = 0.1;
const TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

const EXPECTED_NOT_FOUND_PATHS = [
  /^\/contents\/(?:movie|tv)\/(?:\d+|:tmdbId|\[tmdbId\])\/?$/,
  /^\/person\/(?:\d+|:personId|\[personId\])\/?$/,
  /^\/api\/contents\/(?:movie|tv)\/(?:\d+|:tmdbId|\[tmdbId\])\/?$/,
  /^\/api\/contents\/person\/(?:\d+|:personId|\[personId\])(?:\/credits)?\/?$/,
];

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

function hasStatus(value: unknown): value is { status: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    typeof value.status === 'number'
  );
}

// instrumentation과 page는 따로 번들될 수 있어 instanceof 대신 name으로 판별한다.
function isBackendApiError(value: unknown): value is Error & { status: number } {
  return value instanceof Error && value.name === 'ApiError' && hasStatus(value);
}

function getStatusCode(hint: EventHint): number | undefined {
  return hasStatus(hint.originalException)
    ? hint.originalException.status
    : undefined;
}

export function filterSentryEvent<T extends Event>(
  event: T,
  hint: EventHint,
): T | null {
  if (getStatusCode(hint) === 404 && isExpectedNotFoundPath(event)) {
    return null;
  }

  const error = hint.originalException;
  if (isBackendApiError(error)) {
    // backend가 500의 원래 예외를 직접 보고한다.
    if (error.status === 500) return null;
    if (TRANSIENT_STATUSES.has(error.status)) {
      if (Math.random() >= TRANSIENT_ERROR_SAMPLE_RATE) return null;
      // 표본이므로 Sentry의 건수를 실제 발생 수로 읽지 않게 표시한다.
      event.tags = {
        ...event.tags,
        sample_rate: String(TRANSIENT_ERROR_SAMPLE_RATE),
      };
    }
  }

  return event;
}
