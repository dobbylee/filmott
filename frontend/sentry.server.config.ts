import * as Sentry from '@sentry/nextjs';
import { beforeSendServerEvent, beforeSendServerTransaction } from './src/lib/sentry-server';
import { sampleSentryTrace } from './src/lib/sentry-sampling';

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampler: sampleSentryTrace,
  environment: process.env.NODE_ENV,
  release: process.env.SENTRY_RELEASE,
  beforeSend: beforeSendServerEvent,
  beforeSendTransaction: beforeSendServerTransaction,
});
