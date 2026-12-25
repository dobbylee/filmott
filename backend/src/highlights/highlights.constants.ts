/** Streaming Availability API의 서비스 id와 common/ott-providers.ts의 id. 홈 탭 순서다. */
export const HIGHLIGHT_SERVICES = [
  { apiId: 'netflix', ottId: 'netflix' },
  { apiId: 'disney', ottId: 'disney_plus' },
  { apiId: 'prime', ottId: 'amazon_prime' },
  { apiId: 'apple', ottId: 'apple_tv_plus' },
] as const;

export const UPCOMING_LIST_KEY = 'upcoming';
export const popularListKey = (ottId: string, type: 'movie' | 'tv') =>
  `popular:${ottId}:${type}`;

/** 한국 날짜(YYYY-MM-DD) */
export const toKoreanDate = (date: Date): string =>
  date.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
