import { describe, expect, it } from 'vitest';
import { contentSearchMetadata } from '@/lib/search-index';

const provider = (provider_id: number, provider_name: string) => ({
  provider_id,
  provider_name,
  logo_path: '/logo.jpg',
});

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

const parasite = {
  title: '기생충',
  overview: '전원백수로 살 길 막막하지만 사이는 좋은 기택 가족.',
  releaseDate: '2019-05-30',
  director: '봉준호',
  voteAverage: 8.5,
  voteCount: 20123,
  updatedAt: daysAgo(1),
  watchProviders: {
    flatrate: [
      provider(97, 'Watcha'),
      provider(8, 'Netflix'),
      provider(1796, 'Netflix Standard with Ads'),
      provider(356, 'wavve'),
    ],
    rent: [provider(1883, 'TVING')],
  },
};

describe('contentSearchMetadata', () => {
  it('연도·구독 OTT·평점·리뷰를 줄거리보다 먼저 보여줘야 한다', () => {
    const { title, description } = contentSearchMetadata(parasite, {
      averageRating: 4.5,
      reviewCount: 3,
    });

    expect(title).toBe('기생충 (2019) 넷플릭스·왓챠 정보와 평점');
    expect(description).toBe(
      '기생충 - 2019, 봉준호 감독 · 구독 넷플릭스·왓챠·웨이브 · ' +
        'TMDB 평점 8.5(20,123명) · filmott 리뷰 3개. ' +
        '전원백수로 살 길 막막하지만 사이는 좋은 기택 가족.',
    );
  });

  it('대여·구매만 가능한 OTT를 구독으로 소개하지 않아야 한다', () => {
    const { title, description } = contentSearchMetadata(
      {
        ...parasite,
        watchProviders: { rent: [provider(8, 'Netflix')] },
      },
      null,
    );

    expect(title).toBe('기생충 (2019) 정보와 평점');
    expect(description).not.toContain('구독');
  });

  it.each([
    [36, true],
    [38, false],
  ])('OTT 정보가 %i일 전 것이면 문구에 쓰는지가 %s여야 한다', (days, used) => {
    const { title, description } = contentSearchMetadata(
      { ...parasite, updatedAt: daysAgo(days) },
      null,
    );

    expect(title.includes('넷플릭스')).toBe(used);
    expect(description.includes('구독')).toBe(used);
    expect(description).toContain('TMDB 평점 8.5');
  });

  it('없는 정보는 빈칸이나 0으로 채우지 않아야 한다', () => {
    expect(
      contentSearchMetadata(
        { title: '새 작품', overview: ' ', voteAverage: 0, voteCount: 0 },
        { averageRating: null, reviewCount: 0 },
      ),
    ).toEqual({ title: '새 작품 정보', description: '새 작품 상세 정보.' });
  });

  it('설명은 160자를 넘지 않아야 한다', () => {
    const { description } = contentSearchMetadata(
      { ...parasite, overview: '가'.repeat(500) },
      null,
    );
    expect(description).toHaveLength(160);
  });
});
