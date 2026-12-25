import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));

vi.mock('next/link', () => ({
  default: ({
    prefetch,
    children,
    ...props
  }: React.ComponentProps<'a'> & { prefetch?: boolean }) => (
    <a {...props} data-prefetch={String(prefetch)}>
      {children}
    </a>
  ),
}));

import OttHubPage, { generateMetadata } from '@/app/ott/[provider]/[type]/page';
import OttHubLinks from '@/components/home/OttHubLinks';
import { OTT_HUB_PATHS } from '@/lib/ott-hubs';

const item = (tmdbId: number, title = `작품 ${tmdbId}`) => ({
  tmdbId,
  contentType: 'tv',
  title,
  posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
  releaseDate: '2026-01-02',
  voteAverage: 8.1,
  genreIds: [18],
});
const popular = Array.from({ length: 12 }, (_, index) => item(index + 1));
const props = (provider: string, type: string) => ({
  params: Promise.resolve({ provider, type }),
});
const respond = (body: unknown, status = 200) => {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    Response.json(body, { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('OTT 모음 페이지', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('작품마다 상세 링크를 한 번씩 보여주고 출처를 밝혀야 한다', async () => {
    const fetchMock = respond({ recent: [item(2)], popular });
    render(await OttHubPage(props('disney-plus', 'tv')));

    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(
      /\/contents\/providers\/disney_plus\/tv$/,
    );
    expect(
      screen.getByRole('heading', { level: 1, name: '디즈니+ 시리즈' }),
    ).toBeInTheDocument();
    const links = screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href) => href?.startsWith('/contents/'));
    expect(links).toHaveLength(12);
    expect(new Set(links).size).toBe(12);
    expect(links[0]).toBe('/contents/tv/2');
    // 카드가 많아 상세를 미리 불러오면 서버 요청이 몰린다.
    for (const link of screen.getAllByRole('link', { name: /작품/ }))
      expect(link).toHaveAttribute('data-prefetch', 'false');
    expect(screen.getByText(/JustWatch/)).toBeInTheDocument();
    expect(screen.getByAltText('작품 1')).toHaveAttribute(
      'src',
      'https://image.tmdb.org/t/p/w342/poster.jpg',
    );
  });

  it('고유한 title과 canonical을 갖고 작품이 적으면 색인에서 빼야 한다', async () => {
    respond({ recent: [], popular });
    const metadata = await generateMetadata(props('netflix', 'movie'));
    expect(metadata.title).toBe('넷플릭스 영화 인기작과 최근 1년 화제작');
    expect(metadata.description).toContain('작품 1, 작품 2, 작품 3 등');
    expect(metadata.alternates?.canonical).toBe('/ott/netflix/movie');
    expect(metadata.robots).toBeUndefined();
    expect(metadata.openGraph).toMatchObject({
      title: metadata.title,
      images: ['/icons/og/og-image.png'],
    });
    expect(metadata.twitter).toMatchObject({
      title: metadata.title,
      images: ['/icons/og/og-image.png'],
    });

    respond({ recent: [], popular: popular.slice(0, 11) });
    expect(
      (await generateMetadata(props('netflix', 'movie'))).robots,
    ).toEqual({ index: false, follow: true });
  });

  it.each([
    ['unknown', 'movie'],
    ['netflix', 'person'],
    ['disney_plus', 'movie'],
  ])('/ott/%s/%s는 API를 부르지 않고 404여야 한다', async (provider, type) => {
    const fetchMock = respond({});
    await expect(OttHubPage(props(provider, type))).rejects.toThrow('NOT_FOUND');
    await expect(generateMetadata(props(provider, type))).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('조회 실패를 빈 목록이나 404로 바꾸지 않아야 한다', async () => {
    respond({ message: 'fixture' }, 504);
    await expect(OttHubPage(props('netflix', 'movie'))).rejects.toMatchObject({
      status: 504,
    });
  });

  it('홈에서 모든 모음 페이지로 링크해야 한다', () => {
    render(<OttHubLinks />);
    expect(
      screen.getAllByRole('link').map((link) => link.getAttribute('href')),
    ).toEqual(OTT_HUB_PATHS);
    for (const link of screen.getAllByRole('link'))
      expect(link).toHaveAttribute('data-prefetch', 'false');
    expect(OTT_HUB_PATHS).toHaveLength(10);
  });
});
