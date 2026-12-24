import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' }),
}));
vi.mock('@/app/profile/[userId]/PublicProfileClient', () => ({
  default: ({ profile }: { profile: { nickname: string } }) => <p>{profile.nickname}</p>,
}));

import PublicProfilePage, { generateMetadata } from '@/app/profile/[userId]/page';

const params = Promise.resolve({ userId: '7' });

function stubFetch(status: number) {
  const fetchMock = vi.fn<typeof fetch>(async (input) =>
    String(input).includes('/reviews/')
      ? Response.json({ data: [], total: 0, page: 1, totalPages: 0 })
      : Response.json({ id: 7, nickname: '테스터', message: 'fixture' }, { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('공개 프로필 페이지', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('모든 backend 호출에 Nginx가 확인한 방문자 IP만 전달해야 한다', async () => {
    const fetchMock = stubFetch(200);

    render(await PublicProfilePage({ params }));

    expect(screen.getByText('테스터')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('x-forwarded-for')).toBe('203.0.113.7');
      expect(init?.cache).toBe('no-store');
    }
  });

  it('없는 사용자는 404로 처리해야 한다', async () => {
    stubFetch(404);
    await expect(PublicProfilePage({ params })).rejects.toThrow('NOT_FOUND');
  });

  it.each(['7/../../_next/static/x', '7%2f..%2f_next', '7abc', '-7', '', '9999999999'])(
    '올바르지 않은 주소 %j는 backend를 부르지 않고 404로 처리해야 한다',
    async (userId) => {
      const fetchMock = stubFetch(200);
      const invalid = Promise.resolve({ userId });

      await expect(PublicProfilePage({ params: invalid })).rejects.toThrow('NOT_FOUND');
      await generateMetadata({ params: invalid });

      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([429, 500, 504])(
    '%s는 404로 숨기지 않고 안내하며 검색에 색인하지 않아야 한다',
    async (status) => {
      stubFetch(status);

      render(await PublicProfilePage({ params }));

      expect(screen.getByText('프로필을 불러오지 못했습니다')).toBeInTheDocument();
      expect(await generateMetadata({ params })).toMatchObject({ robots: { index: false } });
    },
  );
});
