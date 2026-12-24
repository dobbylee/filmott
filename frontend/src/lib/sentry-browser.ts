import type { BrowserOptions } from '@sentry/nextjs';
import type { Event, EventHint } from '@sentry/core';
import { sanitizeSentryBreadcrumb, sanitizeSentryEvent } from './sentry-sanitize';

// 오류 한도가 서버 오류로도 넘친다. 브라우저 오류는 경향만 보도록 서버 일시 오류와 같은 10%만 보낸다.
export const BROWSER_ERROR_SAMPLE_RATE = 0.1;

// 코드가 직접 보고하는 건수 적은 실패(예: 소셜 로그인)는 표본으로 줄이지 않는다.
// 이 태그는 보고 함수가 명시적으로 붙일 때만 생기며, global-error처럼 임의 오류를 보내는 곳에는 붙이지 않는다.
export const EXPLICIT_REPORT_TAG = 'explicit_report';
export const EXPLICIT_REPORT_TAGS: Readonly<Record<string, string>> = { [EXPLICIT_REPORT_TAG]: 'true' };

// 브라우저 trace는 span 한도를, 세션은 페이지 로드마다 요청을 쓰므로 끈다. Replay도 기본값에 들어와도 뺀다.
const DISABLED_INTEGRATIONS = new Set(['BrowserTracing', 'BrowserSession', 'Replay']);

// 사용자가 고칠 수 없거나 앱 결함이 아닌 오류. 네트워크 끊김, 요청 취소, 배포 직후 이전 chunk 요청 등.
const IGNORED_ERRORS: (string | RegExp)[] = [
  // SDK가 절대 URL 요청이면 메시지 뒤에 ' (host)'를 붙인다(enhanceFetchErrorMessages 기본값).
  /^(?:TypeError: )?(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)(?: \([^()]*\))?$/,
  /^Network Error$/,
  /^The network connection was lost\.?$/,
  /^The Internet connection appears to be offline\.?$/,
  /^(?:AbortError: )?The (?:user|operation) (?:aborted a request|was aborted)\.?$/,
  /^signal is aborted without reason$/,
  /^canceled$/,
  /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to load chunk/,
  /^ResizeObserver loop/,
  /^Script error\.?$/,
  /^Non-Error promise rejection captured/,
];

// 확장 프로그램과 외부 광고·분석 스크립트에서 난 오류는 앱 결함이 아니다.
const DENIED_URLS: RegExp[] = [
  /^(?:chrome|moz|safari(?:-web)?|ms-browser)-extension:\/\//i,
  /^chrome:\/\//i,
  /^webkit-masked-url:\/\//i,
  /googletagmanager\.com|google-analytics\.com|pagead2\.googlesyndication\.com/i,
];

// 자동화 도구와 이 사이트에 오는 주요 크롤러는 이름으로 판별한다. 버전 표기 없이 오는 크롤러가 많다.
// 이름 목록 밖의 크롤러는 'bot/숫자' 형식으로 잡고, 휴대폰 모델명(CUBOT 등)은 '/'가 없어 걸리지 않는다.
const AUTOMATED_USER_AGENT = new RegExp(
  [
    'HeadlessChrome', 'PhantomJS', 'Puppeteer', 'Playwright', 'Selenium', 'Lighthouse',
    'Googlebot', 'Google-InspectionTool', 'GoogleOther', 'Google-Extended', 'Storebot-Google',
    'AdsBot-Google', 'Mediapartners-Google', 'APIs-Google', 'FeedFetcher-Google',
    'bingbot', 'BingPreview', 'Slurp', 'DuckDuckBot', 'Baiduspider', 'YandexBot',
    'Yeti/', 'Daum/', 'Daumoa', 'PetalBot', 'Bytespider', 'Applebot',
    'facebookexternalhit', 'Facebot', 'meta-externalagent', 'LinkedInBot', 'Twitterbot',
    'AhrefsBot', 'SemrushBot', 'MJ12bot', 'DotBot', 'GPTBot', 'ClaudeBot', 'CCBot',
    'PerplexityBot', 'Amazonbot',
    '\\w*(?:bot|crawler|spider)/\\d',
  ].join('|'),
  'i',
);

interface NavigatorLike {
  userAgent?: string;
  webdriver?: boolean;
}

// 자동화 도구로 띄운 브라우저는 navigator.webdriver가 켜지거나 UA에 표시가 남는다.
// UA 버전만 바꾸는 위장 봇은 UA로 구분할 수 없어 webdriver 신호에 기댄다.
export function isAutomatedBrowser(navigatorLike: NavigatorLike | undefined): boolean {
  if (!navigatorLike) return true;
  if (navigatorLike.webdriver === true) return true;
  return AUTOMATED_USER_AGENT.test(navigatorLike.userAgent ?? '');
}

// 서버 렌더에서 난 오류는 운영 브라우저에 메시지 없이 digest만 가진 Error로 온다.
// 서버 SDK가 원래 예외를 이미 보고했으므로 브라우저에서 다시 보내지 않는다.
function isServerRenderedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'digest' in error &&
    typeof error.digest === 'string' &&
    error.digest.length > 0
  );
}

export function filterBrowserSentryEvent<T extends Event>(
  event: T,
  hint: EventHint,
  random: () => number = Math.random,
): T | null {
  if (isServerRenderedError(hint.originalException)) return null;

  if (event.tags?.[EXPLICIT_REPORT_TAG] !== 'true') {
    if (random() >= BROWSER_ERROR_SAMPLE_RATE) return null;
    // 표본이므로 Sentry의 건수를 실제 발생 수로 읽지 않게 표시한다.
    event.tags = { ...event.tags, sample_rate: String(BROWSER_ERROR_SAMPLE_RATE) };
  }

  return sanitizeSentryEvent(event);
}

export function createBrowserSentryOptions(
  dsn: string | undefined,
  release?: string,
): BrowserOptions | null {
  if (!dsn) return null;

  return {
    dsn,
    environment: process.env.NODE_ENV,
    // 비운 release를 넘기면 withSentryConfig가 빌드 때 넣은 값을 덮으므로 있을 때만 둔다.
    ...(release ? { release } : {}),
    // 표본은 filterBrowserSentryEvent가 sample_rate 표시와 함께 정한다.
    sampleRate: 1,
    sendDefaultPii: false,
    integrations: (defaults) =>
      defaults.filter((integration) => !DISABLED_INTEGRATIONS.has(integration.name)),
    ignoreErrors: IGNORED_ERRORS,
    denyUrls: DENIED_URLS,
    beforeBreadcrumb: sanitizeSentryBreadcrumb,
    beforeSend: (event, hint) => filterBrowserSentryEvent(event, hint),
  };
}
