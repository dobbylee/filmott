import { afterEach, describe, expect, it, vi } from 'vitest';

describe('SERVER_API_BASE', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('운영에서는 공개 주소보다 내부 backend 주소로 SSR 요청을 보내야 한다', async () => {
    vi.stubEnv('API_INTERNAL_URL', 'http://backend-blue:3001/api');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://filmott.kr/api');
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);

    const { fetchApi } = await import('@/lib/fetcher');
    await fetchApi('/highlights');

    expect(fetchMock).toHaveBeenCalledWith(
      'http://backend-blue:3001/api/highlights',
      expect.anything(),
    );
  });

  it('내부 주소가 없으면 기존 공개 주소를 사용해야 한다', async () => {
    vi.stubEnv('API_INTERNAL_URL', '');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://filmott.kr/api');

    const { SERVER_API_BASE } = await import('@/lib/server-api');

    expect(SERVER_API_BASE).toBe('https://filmott.kr/api');
  });

  it('응답이 없으면 25초 뒤 504로 끝내고 signal은 넘기지 않아야 한다', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>(() => new Promise(() => {}));
      vi.stubGlobal('fetch', fetchMock);
      const { fetchApi } = await import('@/lib/fetcher');

      const settled = vi.fn();
      const request = fetchApi('/slow').catch(settled);
      await vi.advanceTimersByTimeAsync(24_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await request;

      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'ApiError', status: 504 }),
      );
      expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('signal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('제때 끝난 요청은 timer를 남기지 않아야 한다', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
      const { fetchApi } = await import('@/lib/fetcher');

      await expect(fetchApi('/fast')).resolves.toEqual({ ok: true });

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
