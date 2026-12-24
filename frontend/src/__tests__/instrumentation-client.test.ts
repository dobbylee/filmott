import { afterEach, describe, expect, it, vi } from 'vitest';

const init = vi.fn();
vi.mock('@sentry/nextjs', () => ({ init: (...args: unknown[]) => init(...args) }));

const DSN = 'https://public@example.invalid/1';
const userChrome =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function loadWith({ dsn, webdriver = false, userAgent = userChrome }: {
  dsn?: string;
  webdriver?: boolean;
  userAgent?: string;
}) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', dsn ?? '');
  vi.stubGlobal('navigator', { userAgent, webdriver });
  await import('@/instrumentation-client');
}

describe('instrumentation-client', () => {
  afterEach(() => {
    init.mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('DSN이 있고 사용자 브라우저이면 한 번 초기화해야 한다', async () => {
    await loadWith({ dsn: DSN });
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0][0]).toMatchObject({ dsn: DSN });
  });

  it('DSN이 없으면 초기화하지 않고 오류도 내지 않아야 한다', async () => {
    await expect(loadWith({})).resolves.toBeUndefined();
    expect(init).not.toHaveBeenCalled();
  });

  it('webdriver가 켜진 브라우저에서는 초기화하지 않아야 한다', async () => {
    await loadWith({ dsn: DSN, webdriver: true });
    expect(init).not.toHaveBeenCalled();
  });

  it('크롤러 UA에서는 초기화하지 않아야 한다', async () => {
    await loadWith({ dsn: DSN, userAgent: 'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)' });
    expect(init).not.toHaveBeenCalled();
  });
});
