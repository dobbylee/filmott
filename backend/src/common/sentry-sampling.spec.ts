import type { TracesSamplerSamplingContext } from '@sentry/core';
import { sampleSentryTrace } from './sentry-sampling';

const sample = (target: string, parentRate?: number, name = 'GET /unused') =>
  sampleSentryTrace({
    name,
    attributes: target ? { 'http.target': target } : {},
    inheritOrSampleWith: (fallback: number) => parentRate ?? fallback,
  } as TracesSamplerSamplingContext);

describe('sampleSentryTrace', () => {
  it.each([
    '/api/',
    '/api/internal/metrics',
    '/api/contents/movie/1',
    '/api/contents/tv/1/related?limit=6',
    '/api/contents/person/1/credits',
    '/api/contents/sitemap',
    '/api/reviews/1/stats',
    '/api/auth/refresh',
  ])('크롤러와 상태 확인 경로 %s는 부모가 표본이어도 제외해야 한다', (path) => {
    expect(sample(path, 1)).toBe(0);
  });

  it.each(['/api/chat/messages', '/api/auth/login?x=1'])(
    '우선 경로 %s는 부모가 표본이 아니어도 높은 비율로 수집해야 한다',
    (path) => {
      expect(sample(path, 0)).toBe(0.5);
    },
  );

  it.each([
    '/api/contents/search?q=/api/chat/',
    '/api/contents/discover',
    '/api/highlights',
    '/api/reviews?contentId=1',
  ])('일반 경로 %s는 부모 결정을 따르고 없으면 1%%를 사용해야 한다', (path) => {
    expect(sample(path)).toBe(0.01);
    expect(sample(path, 1)).toBe(1);
  });

  it('http.target이 없으면 span 이름의 경로를 사용해야 한다', () => {
    expect(sample('', undefined, 'GET /api/contents/movie/1')).toBe(0);
    expect(sample('', undefined, 'cron')).toBe(0.01);
  });
});
