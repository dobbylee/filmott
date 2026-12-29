import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/**
 * 운영 서버에는 IPv6 경로가 없어, Node 기본값(주소당 250ms)이면 IPv4가 조금만 늦어도 ETIMEDOUT으로 끝난다.
 * SYN 재전송(1초)을 기다리면서 요청 전체 제한(TMDB 10초) 안에 다른 주소도 시도할 수 있게 둔다.
 */
export const OUTBOUND_CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

/** 프로세스 전체의 기본값을 바꾼다. axios와 fetch의 외부 연결에 모두 적용된다. */
export function configureOutboundConnections(): void {
  setDefaultAutoSelectFamilyAttemptTimeout(OUTBOUND_CONNECT_ATTEMPT_TIMEOUT_MS);
}
