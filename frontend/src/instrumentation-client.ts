import * as Sentry from '@sentry/nextjs';
import { createBrowserSentryOptions, isAutomatedBrowser } from './lib/sentry-browser';

// Turbopack 빌드는 sentry.client.config.ts를 읽지 않는다. 브라우저 초기화는 이 파일만 맡는다.
const options = createBrowserSentryOptions(
  process.env.NEXT_PUBLIC_SENTRY_DSN,
  process.env.NEXT_PUBLIC_SENTRY_RELEASE,
);

if (options && !isAutomatedBrowser(globalThis.navigator)) {
  Sentry.init(options);
}
