import type { TracesSamplerSamplingContext } from '@sentry/core';

const DEFAULT_TRACE_SAMPLE_RATE = 0.01;

// 크롤러 요청이 대부분이거나 상태 확인용인 경로는 span 한도를 쓰지 않는다.
const UNSAMPLED_PATHS = [
  /^\/contents\//,
  /^\/person\//,
  /^\/robots\.txt$/,
  /^\/sitemap\.xml$/,
  /^\/google-sitemaps\//,
  /^\/_next\//,
];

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
  return context.inheritOrSampleWith(DEFAULT_TRACE_SAMPLE_RATE);
}
