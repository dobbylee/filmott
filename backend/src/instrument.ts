import * as Sentry from '@sentry/nestjs';
import {
  filterSentryEvent,
  sanitizeSentryBreadcrumb,
  sanitizeSentrySpan,
  sanitizeSentryTransaction,
} from './common/sentry-filter';
import { sampleSentryTrace } from './common/sentry-sampling';

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampler: sampleSentryTrace,
  // 본문은 JSON 문자열로 수집돼 비밀번호와 대화 내용이 정제되지 않는다.
  integrations: [
    Sentry.httpIntegration({
      maxIncomingRequestBodySize: 'none',
      // SDK 기본값에 요청 제한(429)을 더한다. 반복 호출이 span 한도를 쓰지 않게 한다.
      dropSpansForIncomingRequestStatusCodes: [
        [401, 404],
        [301, 303],
        [305, 399],
        429,
      ],
    }),
  ],
  environment: process.env.NODE_ENV,
  enabled: process.env.NODE_ENV === 'production',
  release: process.env.SENTRY_RELEASE,
  beforeBreadcrumb: sanitizeSentryBreadcrumb,
  beforeSend: filterSentryEvent,
  beforeSendSpan: sanitizeSentrySpan,
  beforeSendTransaction: sanitizeSentryTransaction,
});
