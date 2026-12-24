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
  // 저장소 루트의 AGENTS.md를 쓰므로 next dev가 별도 파일을 만들지 않게 한다.
  agentRules: false,
  cacheMaxMemorySize: 256 * 1024 * 1024,
  experimental: {
    isrFlushToDisk: false,
    agentUpgrade: false,
  },
  // 포스터는 TMDB CDN, 프로필은 업로드할 때 이미 크기를 줄인다.
  // /_next/image를 닫아 외부 이미지를 서버가 대신 받아 처리하지 않게 한다.
  images: { unoptimized: true },
};

export default withSentryConfig(nextConfig, {
  silent: true,
  // 브라우저 trace를 쓰지 않으므로 navigation 계측 hook을 두지 않는다.
  suppressOnRouterTransitionStartWarning: true,
  sourcemaps: {
    disable: true,
  },
});
