import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpHeadersToSpanAttributes } from '@sentry/core';
import type { ErrorEvent, EventHint, TransactionEvent } from '@sentry/core';
import type { NodeOptions } from '@sentry/nextjs';
import { ApiError } from '@/lib/fetcher';

const init = vi.fn();
vi.mock('@sentry/nextjs', () => ({ init: (...args: unknown[]) => init(...args) }));

type ServerOptions = Pick<NodeOptions, 'tracesSampler' | 'tracesSampleRate'> & {
  beforeSend: (event: ErrorEvent, hint: EventHint) => ErrorEvent | null;
  beforeSendTransaction: (event: TransactionEvent) => TransactionEvent | null;
};

async function loadOptions(config: 'server' | 'edge'): Promise<ServerOptions> {
  vi.resetModules();
  init.mockReset();
  if (config === 'server') await import('../../sentry.server.config');
  else await import('../../sentry.edge.config');
  return init.mock.calls[0][0] as ServerOptions;
}

// 설치된 SDK가 요청 header를 span attribute로 바꾸는 실제 형태로 만든다.
// filmott_social_signup처럼 SDK의 민감 cookie 이름 목록에 없는 cookie는 SDK가 가리지 않는다.
function sdkRequestHeaderAttributes() {
  return httpHeadersToSpanAttributes({
    referer: 'https://filmott.kr/auth/callback?code=oauth-secret&state=state-secret',
    cookie: 'filmott_social_signup=signup-cookie-secret; refresh_token=refresh-cookie-secret; theme=dark',
    'user-agent': 'Mozilla/5.0',
  });
}

function sdkResponseHeaderAttributes() {
  return httpHeadersToSpanAttributes(
    { 'set-cookie': 'filmott_social_signup=set-cookie-secret; Path=/; HttpOnly' },
    false,
    'response',
  );
}

function ssrTransaction(): TransactionEvent {
  return {
    type: 'transaction',
    transaction: 'GET /',
    contexts: {
      trace: {
        span_id: 'a025a75b9ee386e1',
        trace_id: 'e550b32a950549d3bea68b3c0d51cda5',
        data: {
          'http.target': '/?code=oauth-secret&state=state-secret',
          ...sdkRequestHeaderAttributes(),
          ...sdkResponseHeaderAttributes(),
        },
      },
    },
    spans: [
      {
        span_id: 'b1',
        trace_id: 'e550b32a950549d3bea68b3c0d51cda5',
        start_timestamp: 1,
        data: { 'http.url': 'https://filmott.kr/api/auth/token?token=token-secret' },
      },
    ],
  };
}

describe.each(['server', 'edge'] as const)('sentry.%s.config', (config) => {
  afterEach(() => vi.restoreAllMocks());

  it('transaction의 Referer·Cookie·URL query 비밀값을 가려야 한다', async () => {
    const options = await loadOptions(config);
    const fixture = JSON.stringify(ssrTransaction());
    // fixture가 SDK가 가리지 않는 cookie 값을 실제로 담고 있어야 검사가 의미 있다.
    expect(fixture).toContain('http.request.header.cookie.filmott_social_signup');
    expect(fixture).toContain('signup-cookie-secret');
    expect(fixture).toContain('http.response.header.set_cookie.filmott_social_signup');

    const payload = JSON.stringify(options.beforeSendTransaction(ssrTransaction()));
    expect(payload).not.toMatch(/oauth-secret|state-secret|cookie-secret|token-secret/);
    expect(payload).toContain('"http.request.header.cookie.filmott_social_signup":"[REDACTED]"');
    expect(payload).toContain('/auth/callback');
    expect(payload).toContain('Mozilla/5.0');
  });

  it('오류 이벤트의 request header와 breadcrumb 비밀값을 가려야 한다', async () => {
    const options = await loadOptions(config);
    const event = options.beforeSend(
      {
        type: undefined,
        message: 'connect failed code=ETIMEDOUT',
        request: {
          url: 'https://filmott.kr/?code=oauth-secret',
          headers: { referer: 'https://filmott.kr/auth/callback?state=state-secret', cookie: 'a=cookie-secret' },
        },
        breadcrumbs: [{ data: { url: '/api/auth/token?token=token-secret' } }],
      },
      { originalException: new Error('render failed') },
    );
    const payload = JSON.stringify(event);
    expect(payload).not.toMatch(/oauth-secret|state-secret|cookie-secret|token-secret/);
    expect(payload).toContain('code=ETIMEDOUT');
  });

  it('기존 서버 필터의 500 중복 버림과 일시 오류 표본은 그대로여야 한다', async () => {
    const options = await loadOptions(config);
    const hint = (status: number): EventHint => ({ originalException: new ApiError('fixture', status, '') });
    expect(options.beforeSend({ type: undefined }, hint(500))).toBeNull();

    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(options.beforeSend({ type: undefined }, hint(503))).toBeNull();
    random.mockReturnValue(0);
    expect(options.beforeSend({ type: undefined }, hint(503))?.tags).toEqual({ sample_rate: '0.1' });
  });

  it('trace 표본 설정은 바뀌지 않아야 한다', async () => {
    const options = await loadOptions(config);
    // resetModules로 다시 불러와 함수 동일성 대신 이름을 본다.
    if (config === 'server') expect(options.tracesSampler?.name).toBe('sampleSentryTrace');
    else expect(options.tracesSampleRate).toBe(0.1);
  });
});
