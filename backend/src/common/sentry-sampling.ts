import type { TracesSamplerSamplingContext } from '@sentry/core';

const DEFAULT_TRACE_SAMPLE_RATE = 0.01;

// 크롤러 요청이 대부분이라 표본의 진단 가치가 낮고 span 한도를 소모한다.
const UNSAMPLED_PATHS = [
  /^\/api\/?$/,
  /^\/api\/internal(?:\/|$)/,
  /^\/api\/contents\/(?:movie|tv|person)\//,
  /^\/api\/contents\/sitemap(?:\/|$)/,
  // 작품 페이지 SSR이 함께 호출하는 통계와, 첫 로드의 /users/me가 401이면 호출하는 세션 갱신이다.
  /^\/api\/reviews\/\d+\/stats$/,
  /^\/api\/auth\/refresh$/,
];

// 응답 시간과 실패 원인을 추적할 표본을 남긴다. 제한에 걸린 429는 instrument.ts에서 버린다.
const PRIORITY_PATHS = [/^\/api\/chat\//, /^\/api\/auth\//];
const PRIORITY_TRACE_SAMPLE_RATE = 0.5;

function getRequestPath(context: TracesSamplerSamplingContext): string | null {
  const target = context.attributes?.['http.target'];
  const value =
    typeof target === 'string' ? target : context.name.replace(/^[A-Z]+ /, '');
  return value.startsWith('/') ? value.split(/[?#]/)[0] : null;
}

export function sampleSentryTrace(
  context: TracesSamplerSamplingContext,
): number {
  const path = getRequestPath(context);
  if (path && UNSAMPLED_PATHS.some((pattern) => pattern.test(path))) return 0;
  if (path && PRIORITY_PATHS.some((pattern) => pattern.test(path))) {
    return PRIORITY_TRACE_SAMPLE_RATE;
  }
  return context.inheritOrSampleWith(DEFAULT_TRACE_SAMPLE_RATE);
}
