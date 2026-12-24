import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ErrorEvent } from '@sentry/core';
import {
  BROWSER_ERROR_SAMPLE_RATE,
  EXPLICIT_REPORT_TAG,
  EXPLICIT_REPORT_TAGS,
  createBrowserSentryOptions,
  filterBrowserSentryEvent,
  isAutomatedBrowser,
} from '@/lib/sentry-browser';
import { startRecordingBrowserSentry } from './sentry-browser-recorder';

const DSN = 'https://public@example.invalid/1';
const keep = () => 0;
const drop = () => BROWSER_ERROR_SAMPLE_RATE;

function errorEvent(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  return { type: undefined, ...overrides } as ErrorEvent;
}

// 운영 빌드에서 서버 컴포넌트 오류는 메시지를 숨기고 digest만 붙여 브라우저로 보낸다.
function serverRenderedError(): Error & { digest: string } {
  return Object.assign(
    new Error(
      'An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.',
    ),
    { digest: '2338162453' },
  );
}

describe('createBrowserSentryOptions', () => {
  it('DSN이 없으면 초기화 옵션을 만들지 않아야 한다', () => {
    expect(createBrowserSentryOptions(undefined)).toBeNull();
    expect(createBrowserSentryOptions('')).toBeNull();
  });

  it('trace와 Replay 표본 옵션 없이 오류만 수집해야 한다', () => {
    const options = createBrowserSentryOptions(DSN);
    expect(options?.tracesSampleRate).toBeUndefined();
    expect(options?.tracesSampler).toBeUndefined();
    expect(options?.replaysSessionSampleRate).toBeUndefined();
    expect(options?.replaysOnErrorSampleRate).toBeUndefined();
    expect(options?.sendDefaultPii).toBe(false);
  });

  it('release가 없으면 빌드 때 주입된 release를 덮지 않아야 한다', () => {
    expect(createBrowserSentryOptions(DSN)).not.toHaveProperty('release');
    expect(createBrowserSentryOptions(DSN, 'abc')?.release).toBe('abc');
  });
});

describe('실제 브라우저 SDK를 거친 전송', () => {
  afterEach(() => vi.restoreAllMocks());

  it('SDK의 trace·세션·Replay integration을 실제 이름으로 제거해야 한다', async () => {
    const recorder = await startRecordingBrowserSentry();
    try {
      expect(recorder.removedNames.length).toBe(3);
      for (const name of recorder.removedNames) {
        expect(recorder.client.getIntegrationByName(name)).toBeUndefined();
      }
      // 제거 대상 외의 기본 integration은 그대로 둔다.
      expect(recorder.keptNames).toContain('GlobalHandlers');
      for (const name of recorder.keptNames) {
        expect(recorder.client.getIntegrationByName(name)).toBeDefined();
      }
    } finally {
      await recorder.close();
    }
  });

  it.each(['Failed to fetch (filmott.kr)', 'Load failed (filmott.kr)', 'Failed to fetch'])(
    'SDK가 host를 붙인 네트워크 오류 "%s"도 보내지 않아야 한다',
    async (message) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const recorder = await startRecordingBrowserSentry();
      try {
        recorder.sentry.captureException(new TypeError(message));
        recorder.sentry.captureException(new TypeError('NetworkError when attempting to fetch resource. (filmott.kr)'));
        recorder.sentry.captureException(new TypeError('Cannot read properties of undefined'));
        expect((await recorder.flush()).map((event) => event.exception?.values?.[0]?.value)).toEqual([
          'Cannot read properties of undefined',
        ]);
      } finally {
        await recorder.close();
      }
    },
  );

  it('서버 렌더 오류는 digest가 있으면 표본과 관계없이 보내지 않아야 한다', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const recorder = await startRecordingBrowserSentry();
    try {
      recorder.sentry.captureException(serverRenderedError());
      expect(await recorder.flush()).toEqual([]);
    } finally {
      await recorder.close();
    }
  });

  it('명시적 보고 태그가 있으면 표본에서 빠져도 보내야 한다', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const recorder = await startRecordingBrowserSentry();
    try {
      recorder.sentry.captureException(new Error('Auth failure: social_auth_callback (502)'), {
        tags: { ...EXPLICIT_REPORT_TAGS, feature: 'auth' },
      });
      recorder.sentry.captureException(new Error('임의 오류'));
      const events = await recorder.flush();
      expect(events.map((event) => event.exception?.values?.[0]?.value)).toEqual([
        'Auth failure: social_auth_callback (502)',
      ]);
      expect(events[0].tags).not.toHaveProperty('sample_rate');
    } finally {
      await recorder.close();
    }
  });

  it('전송된 envelope에서 code·state·token을 가려야 한다', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const recorder = await startRecordingBrowserSentry();
    try {
      recorder.sentry.addBreadcrumb({
        category: 'navigation',
        data: { from: '/login', to: '/auth/callback?code=oauth-secret&state=state-secret' },
      });
      recorder.sentry.captureException(new Error('connect failed code=ETIMEDOUT'), {
        extra: { url: 'https://filmott.kr/api/auth/token?token=token-secret' },
      });
      const payload = JSON.stringify(await recorder.flush());
      expect(payload).not.toMatch(/oauth-secret|state-secret|token-secret/);
      expect(payload).toContain('code=ETIMEDOUT');
      expect(payload).toContain('"sample_rate":"0.1"');
    } finally {
      await recorder.close();
    }
  });
});

describe('isAutomatedBrowser', () => {
  const chrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  it('webdriver가 켜진 브라우저는 UA가 정상이어도 자동화로 판단해야 한다', () => {
    expect(isAutomatedBrowser({ userAgent: chrome, webdriver: true })).toBe(true);
  });

  // 각 크롤러가 실제로 보내는 UA를 다른 크롤러 이름과 섞지 않고 하나씩 넣는다.
  it.each([
    ['HeadlessChrome', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36'],
    ['Googlebot', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'],
    ['Google-InspectionTool', 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.204 Mobile Safari/537.36 (compatible; Google-InspectionTool/1.0;)'],
    ['GoogleOther', 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.204 Mobile Safari/537.36 (compatible; GoogleOther)'],
    ['AdsBot-Google-Mobile', 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_7_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.1.2 Mobile/15E148 Safari/604.1 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)'],
    ['Yeti', 'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)'],
    ['Daum', 'Mozilla/5.0 (compatible; Daum/4.1; +http://cs.daum.net/faq/15/4118.html?faqId=28966)'],
    ['PetalBot', 'Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)'],
    ['Bytespider', 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)'],
    ['Baiduspider', 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)'],
    ['AhrefsBot', 'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)'],
  ])('%s UA는 자동화로 판단해야 한다', (_name, userAgent) => {
    expect(isAutomatedBrowser({ userAgent, webdriver: false })).toBe(true);
  });

  it.each([
    ['Windows Chrome', chrome],
    ['카카오톡 인앱', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 10.8.5'],
    ['네이버 인앱', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 NAVER(inapp; search; 2000; 12.6.3; 15PRO)'],
    ['다음 앱', 'Mozilla/5.0 (Linux; Android 14; SM-S921N Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36 DaumApps/4.12.3 DaumDevice/mobile'],
    ['CUBOT 기기', 'Mozilla/5.0 (Linux; Android 9; CUBOT P30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'],
  ])('%s 사용자는 자동화로 판단하지 않아야 한다', (_name, userAgent) => {
    expect(isAutomatedBrowser({ userAgent, webdriver: false })).toBe(false);
  });

  it('navigator가 없으면 초기화하지 않도록 자동화로 판단해야 한다', () => {
    expect(isAutomatedBrowser(undefined)).toBe(true);
  });
});

describe('filterBrowserSentryEvent', () => {
  it('표본 비율만큼만 보내고 sample_rate를 표시해야 한다', () => {
    expect(filterBrowserSentryEvent(errorEvent(), {}, drop)).toBeNull();
    expect(
      filterBrowserSentryEvent(errorEvent(), {}, () => BROWSER_ERROR_SAMPLE_RATE - 0.001)?.tags,
    ).toEqual({ sample_rate: '0.1' });
  });

  it('digest가 없거나 비어 있으면 서버 렌더 오류로 보지 않아야 한다', () => {
    expect(filterBrowserSentryEvent(errorEvent(), { originalException: new Error('x') }, keep)).not.toBeNull();
    expect(
      filterBrowserSentryEvent(errorEvent(), { originalException: Object.assign(new Error('x'), { digest: '' }) }, keep),
    ).not.toBeNull();
    expect(filterBrowserSentryEvent(errorEvent(), { originalException: serverRenderedError() }, keep)).toBeNull();
  });

  it.each([
    ['태그 없음', undefined],
    ['auth 기능 태그만 있음', { feature: 'auth' }],
    ['표시 값이 true가 아님', { [EXPLICIT_REPORT_TAG]: 'yes' }],
    ['다른 이름의 비슷한 태그', { explicit: 'true', report: 'true' }],
  ])('명시적 보고 표시가 정확하지 않으면(%s) 표본에 넣어야 한다', (_name, tags) => {
    expect(filterBrowserSentryEvent(errorEvent({ tags }), {}, drop)).toBeNull();
  });

  it('명시적 보고 표시가 있으면 표본에서 빼고 sample_rate를 붙이지 않아야 한다', () => {
    const event = filterBrowserSentryEvent(errorEvent({ tags: { ...EXPLICIT_REPORT_TAGS } }), {}, drop);
    expect(event?.tags).toEqual(EXPLICIT_REPORT_TAGS);
  });

  it('명시적 보고도 digest가 있으면 보내지 않아야 한다', () => {
    expect(
      filterBrowserSentryEvent(errorEvent({ tags: { ...EXPLICIT_REPORT_TAGS } }), { originalException: serverRenderedError() }, keep),
    ).toBeNull();
  });

  it('소셜 로그인 code와 state, cookie와 인증 header를 가려야 한다', () => {
    const event = errorEvent({
      message: 'connect failed code=ETIMEDOUT',
      request: {
        url: 'https://filmott.kr/auth/callback?code=oauth-secret&state=state-secret',
        headers: {
          Cookie: 'refresh=cookie-secret',
          Authorization: 'Bearer header-secret',
          'User-Agent': 'Mozilla/5.0',
        },
        cookies: { refresh: 'cookies-secret' },
      },
      breadcrumbs: [
        {
          category: 'navigation',
          data: { from: '/login', to: '/auth/callback?state=state-secret&code=oauth-secret' },
        },
        {
          category: 'fetch',
          data: { url: 'https://filmott.kr/api/auth/token?token=token-secret', method: 'POST' },
        },
      ],
    });

    const payload = JSON.stringify(filterBrowserSentryEvent(event, {}, keep));

    for (const secret of ['oauth-secret', 'state-secret', 'cookie-secret', 'cookies-secret', 'header-secret', 'token-secret']) {
      expect(payload).not.toContain(secret);
    }
    expect(payload).toContain('code=ETIMEDOUT');
    expect(payload).toContain('/auth/callback');
    expect(payload).toContain('Mozilla/5.0');
  });
});
