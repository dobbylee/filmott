import { describe, expect, it } from 'vitest';
import type { TracesSamplerSamplingContext } from '@sentry/core';
import { sampleSentryTrace } from '@/lib/sentry-sampling';

const sample = (target: string, parentRate?: number) =>
  sampleSentryTrace({
    name: 'GET /unused',
    attributes: { 'http.target': target },
    inheritOrSampleWith: (fallback: number) => parentRate ?? fallback,
  } as TracesSamplerSamplingContext);

describe('sampleSentryTrace', () => {
  it.each([
    '/contents/movie/1',
    '/person/1?_rsc=x',
    '/robots.txt',
    '/sitemap.xml',
    '/google-sitemaps/ott',
    '/_next/static/a.js',
  ])('크롤러와 상태 확인 경로 %s는 수집하지 않아야 한다', (path) => {
    expect(sample(path, 1)).toBe(0);
  });

  it.each(['/', '/discover', '/search?q=/person/1'])(
    '일반 경로 %s는 기본 1%% 또는 부모 결정을 따라야 한다',
    (path) => {
      expect(sample(path)).toBe(0.01);
      expect(sample(path, 1)).toBe(1);
    },
  );
});
