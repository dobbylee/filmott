import type { Event, EventHint, TransactionEvent } from '@sentry/core';
import { filterSentryEvent } from './sentry-filter';
import { sanitizeSentryEvent } from './sentry-sanitize';

// SSR 오류와 transaction에는 Referer·Cookie header와 요청 URL의 query가 실린다.
// 기존 필터와 표본을 먼저 적용하고, 보낼 이벤트만 backend와 같은 규칙으로 가린다.
export function beforeSendServerEvent<T extends Event>(event: T, hint: EventHint): T | null {
  const filtered = filterSentryEvent(event, hint);
  return filtered ? sanitizeSentryEvent(filtered) : null;
}

export function beforeSendServerTransaction(event: TransactionEvent): TransactionEvent {
  return sanitizeSentryEvent(event);
}
