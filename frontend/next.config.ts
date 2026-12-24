import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';

const nextConfig: NextConfig = {
  ...(process.env.FILMOTT_HARNESS_ROOT
    ? {
        turbopack: { root: process.env.FILMOTT_HARNESS_ROOT },
        outputFileTracingRoot: process.env.FILMOTT_HARNESS_ROOT,
      }
    : {}),
  output: 'standalone',
  cacheMaxMemorySize: 256 * 1024 * 1024,
  experimental: {
    isrFlushToDisk: false,
  },
  // 포스터는 TMDB CDN, 프로필은 업로드할 때 이미 크기를 줄인다.
  // /_next/image를 닫아 외부 이미지를 서버가 대신 받아 처리하지 않게 한다.
  images: { unoptimized: true },
};

export default withSentryConfig(nextConfig, {
  silent: true,
  sourcemaps: {
    disable: true,
  },
});
