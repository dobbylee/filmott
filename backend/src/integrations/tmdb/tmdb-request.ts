/**
 * TMDB로 보낸 HTTP 요청의 종류. 지표 label로 쓰므로 이 목록만 쓴다.
 * content_detail: 작품 상세, person: 인물 상세·출연작, search: 검색, discover: 조건 탐색,
 * other: 그 밖(인기·상영 중 목록, OTT 제공 정보만 조회 등)
 */
export const TMDB_REQUEST_KINDS = [
  'content_detail',
  'person',
  'search',
  'discover',
  'other',
] as const;
export type TmdbRequestKind = (typeof TMDB_REQUEST_KINDS)[number];

/**
 * 요청 하나의 결과. 재시도는 별개의 요청이다.
 * failed: 연결 실패·시간 초과·5xx·404와 429가 아닌 4xx, 보낸 뒤 우리 쪽이 취소한 요청
 */
export const TMDB_REQUEST_OUTCOMES = [
  'succeeded',
  'not_found',
  'rate_limited',
  'failed',
] as const;
export type TmdbRequestOutcome = (typeof TMDB_REQUEST_OUTCOMES)[number];

export type TmdbRequestObserver = (
  kind: TmdbRequestKind,
  outcome: TmdbRequestOutcome,
) => void;

/** 경로에 든 id는 버리고 종류만 남긴다. */
export function tmdbRequestKind(path: string): TmdbRequestKind {
  if (/^\/(movie|tv)\/\d+$/.test(path)) return 'content_detail';
  const [, resource] = path.split('/');
  if (
    resource === 'person' ||
    resource === 'search' ||
    resource === 'discover'
  ) {
    return resource;
  }
  return 'other';
}

export function tmdbFailureOutcome(
  status: number | undefined,
): TmdbRequestOutcome {
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return 'failed';
}
