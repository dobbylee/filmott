import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/**
 * 외부 host의 주소 하나에 연결을 시도하는 시간.
 *
 * Node는 주소가 여러 개면 하나씩 시도하고 기본 250ms 뒤 다음으로 넘어간다. 운영 서버에는 IPv6 경로가 없어
 * IPv4 연결이 250ms를 넘기면 남은 IPv6 시도까지 모두 실패하고 요청이 ETIMEDOUT으로 끝난다.
 * 유실된 SYN을 다시 보내는 1초를 넘기고, 요청 전체 제한(TMDB 10초) 안에서 다른 주소도 시도할 수 있게 둔다.
 */
export const OUTBOUND_CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

/** 프로세스 전체의 기본값을 바꾼다. axios와 fetch의 외부 연결에 모두 적용된다. */
export function configureOutboundConnections(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(OUTBOUND_CONNECT_ATTEMPT_TIMEOUT_MS);
}
