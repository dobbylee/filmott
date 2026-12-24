import * as Sentry from '@sentry/nestjs';
import { sampleSentryTrace } from './common/sentry-sampling';
import './instrument';

jest.mock('@sentry/nestjs', () => ({
  init: jest.fn(),
  httpIntegration: jest.fn(() => ({ name: 'Http' })),
}));

describe('Sentry 초기화', () => {
  it('요청 본문을 수집하지 않고 경로별 표본을 사용해야 한다', () => {
    expect(Sentry.httpIntegration).toHaveBeenCalledWith({
      maxIncomingRequestBodySize: 'none',
      dropSpansForIncomingRequestStatusCodes: [
        [401, 404],
        [301, 303],
        [305, 399],
        429,
      ],
    });
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({
        tracesSampler: sampleSentryTrace,
        integrations: [{ name: 'Http' }],
      }),
    );
  });
});
