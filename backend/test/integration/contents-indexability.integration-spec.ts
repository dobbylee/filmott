import { ContentCatalogService } from '../../src/contents/services/content-catalog.service';
import { ContentIndexingService } from '../../src/contents/services/content-indexing.service';
import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Content } from '../../src/contents/content.entity';
import {
  TmdbNotFoundError,
  TmdbService,
} from '../../src/integrations/tmdb/tmdb.service';
import {
  createIntegrationDataSource,
  hasIntegrationDatabaseConfig,
  resetIntegrationDatabase,
} from './helpers/database';
import { createIntegrationFixtures } from './helpers/fixtures';

const describeWithDb = hasIntegrationDatabaseConfig()
  ? describe
  : describe.skip;

describeWithDb('contents indexability integration', () => {
  const getDetails = jest.fn();
  let dataSource: DataSource;
  let moduleRef: TestingModule;
  let catalogService: ContentCatalogService;
  let indexingService: ContentIndexingService;

  beforeAll(async () => {
    dataSource = await createIntegrationDataSource();
    moduleRef = await Test.createTestingModule({
      providers: [
        ContentCatalogService,
        ContentIndexingService,
        {
          provide: getRepositoryToken(Content),
          useValue: dataSource.getRepository(Content),
        },
        {
          provide: TmdbService,
          useValue: { getDetails },
        },
      ],
    }).compile();
    catalogService = moduleRef.get(ContentCatalogService);
    indexingService = moduleRef.get(ContentIndexingService);
  });

  beforeEach(async () => {
    await resetIntegrationDatabase(dataSource);
  });

  afterAll(async () => {
    await moduleRef?.close();
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('상세와 sitemap이 동일한 품질 신호로 작품을 판정해야 한다', async () => {
    const fixtures = createIntegrationFixtures(dataSource);
    const common = {
      posterUrl: '/poster.jpg',
      overview: '검색에 제공할 줄거리',
      releaseDate: new Date('2026-01-01T00:00:00.000Z'),
      voteCount: 0,
      watchProviders: null,
    };
    const byVote = await fixtures.content({
      ...common,
      tmdbId: 610001,
      voteCount: 100,
    });
    const byReview = await fixtures.content({
      ...common,
      tmdbId: 610002,
    });
    const reviewer = await fixtures.user();
    await fixtures.review({ userId: reviewer.id, contentId: byReview.id });
    const byRanking = await fixtures.content({
      ...common,
      tmdbId: 610003,
    });
    await fixtures.ranking({ contentId: byRanking.id });
    const byProvider = await fixtures.content({
      ...common,
      tmdbId: 610004,
      watchProviders: {
        flatrate: [
          {
            provider_id: 8,
            provider_name: 'Netflix',
            logo_path: '/netflix.png',
          },
        ],
      },
    });
    const withoutSignal = await fixtures.content({
      ...common,
      tmdbId: 610005,
    });
    const withoutOverview = await fixtures.content({
      ...common,
      tmdbId: 610006,
      overview: '   ',
      voteCount: 1000,
    });

    await expect(
      catalogService.getContentDetail(byVote.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: true });
    await expect(
      catalogService.getContentDetail(byReview.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: true });
    await expect(
      catalogService.getContentDetail(byRanking.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: true });
    await expect(
      catalogService.getContentDetail(byProvider.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: true });
    await expect(
      catalogService.getContentDetail(withoutSignal.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: false });
    await expect(
      catalogService.getContentDetail(withoutOverview.tmdbId, 'movie'),
    ).resolves.toMatchObject({ searchIndexable: false });

    const sitemapTmdbIds = new Set(
      (await indexingService.getSitemapContents()).map((item) => item.tmdbId),
    );
    expect(sitemapTmdbIds).toEqual(
      new Set([
        byVote.tmdbId,
        byReview.tmdbId,
        byRanking.tmdbId,
        byProvider.tmdbId,
      ]),
    );
  });

  it('TMDB 정보가 그대로여도 다시 확인한 시각이 저장되고, 삭제된 작품은 그대로여야 한다', async () => {
    const fixtures = createIntegrationFixtures(dataSource);
    const repo = dataSource.getRepository(Content);
    const checkedAt = new Date('2026-01-01T00:00:00.000Z');
    const content = await fixtures.content({
      tmdbId: 620001,
      title: '그대로인 작품',
      director: null,
      originCountry: null,
      credits: [],
      watchProviders: null,
      updatedAt: checkedAt,
    });
    const updatedAt = async () =>
      (await repo.findOneByOrFail({ id: content.id })).updatedAt;
    expect(await updatedAt()).toEqual(checkedAt);

    getDetails.mockRejectedValueOnce(new TmdbNotFoundError('/movie/620001'));
    await expect(
      catalogService.refetchByTmdbId(content.tmdbId, 'movie'),
    ).rejects.toThrow();
    expect(await updatedAt()).toEqual(checkedAt);

    // vote_average가 없는 응답이라 저장된 값과 달라지는 column이 없다.
    getDetails.mockResolvedValueOnce({
      id: content.tmdbId,
      title: content.title,
      vote_count: content.voteCount,
      genres: content.genres,
      adult: content.adult,
    });
    const before = Date.now();
    await catalogService.refetchByTmdbId(content.tmdbId, 'movie');
    expect((await updatedAt()).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('Google sitemap 관찰 cohort를 신호와 투표 구간별로 겹치지 않게 분리해야 한다', async () => {
    const fixtures = createIntegrationFixtures(dataSource);
    const createdAt = new Date('2026-09-01T00:00:00.000Z');
    const common = {
      posterUrl: '/poster.jpg',
      overview: '검색에 제공할 줄거리',
      releaseDate: new Date('2026-01-01T00:00:00.000Z'),
      voteCount: 0,
      watchProviders: null,
      createdAt,
      updatedAt: createdAt,
    };
    const provider = {
      flatrate: [
        {
          provider_id: 8,
          provider_name: 'Netflix',
          logo_path: '/netflix.png',
        },
      ],
    };
    const byReview = await fixtures.content({
      ...common,
      tmdbId: 620001,
      voteCount: 5000,
      watchProviders: provider,
    });
    const reviewer = await fixtures.user();
    await fixtures.review({
      userId: reviewer.id,
      contentId: byReview.id,
      createdAt,
      updatedAt: createdAt,
    });
    const contentUpdatedAt = new Date('2026-09-04T00:00:00.000Z');
    await dataSource
      .getRepository(Content)
      .update(byReview.id, { updatedAt: contentUpdatedAt });
    const byRanking = await fixtures.content({
      ...common,
      tmdbId: 620002,
    });
    await fixtures.ranking({ contentId: byRanking.id });
    const providerHigh = await fixtures.content({
      ...common,
      tmdbId: 620003,
      voteCount: 2500,
      watchProviders: provider,
    });
    const providerHighBoundary = await fixtures.content({
      ...common,
      tmdbId: 620004,
      voteCount: 2000,
      watchProviders: provider,
    });
    const providerMidHighBoundary = await fixtures.content({
      ...common,
      tmdbId: 620005,
      voteCount: 1999,
      watchProviders: provider,
    });
    const providerMidLowBoundary = await fixtures.content({
      ...common,
      tmdbId: 620006,
      voteCount: 1000,
      watchProviders: provider,
    });
    await fixtures.content({
      ...common,
      tmdbId: 620007,
      voteCount: 999,
      watchProviders: provider,
    });
    await fixtures.content({
      ...common,
      tmdbId: 620008,
      voteCount: 5000,
      watchProviders: provider,
      adult: true,
    });
    await fixtures.content({
      ...common,
      tmdbId: 620009,
      overview: '   ',
      voteCount: 5000,
      watchProviders: provider,
    });

    const filmottSignal =
      await indexingService.getGoogleSitemapContents('filmott-signal');
    const providerHighItems =
      await indexingService.getGoogleSitemapContents('provider-high');
    const providerMidItems =
      await indexingService.getGoogleSitemapContents('provider-mid');
    const filmottIds = new Set(filmottSignal.map((item) => item.tmdbId));
    const providerHighIds = new Set(
      providerHighItems.map((item) => item.tmdbId),
    );
    const providerMidIds = new Set(providerMidItems.map((item) => item.tmdbId));

    expect(filmottIds).toEqual(new Set([byReview.tmdbId, byRanking.tmdbId]));
    expect(
      filmottSignal.find((item) => item.tmdbId === byReview.tmdbId)
        ?.lastModified,
    ).toEqual(contentUpdatedAt);
    expect(providerHighIds).toEqual(
      new Set([providerHigh.tmdbId, providerHighBoundary.tmdbId]),
    );
    expect(providerMidIds).toEqual(
      new Set([providerMidHighBoundary.tmdbId, providerMidLowBoundary.tmdbId]),
    );
    expect(providerHighItems.map((item) => item.tmdbId)).toEqual([
      providerHigh.tmdbId,
      providerHighBoundary.tmdbId,
    ]);
    expect(
      [...filmottIds].filter(
        (tmdbId) => providerHighIds.has(tmdbId) || providerMidIds.has(tmdbId),
      ),
    ).toEqual([]);
    expect(
      [...providerHighIds].filter((tmdbId) => providerMidIds.has(tmdbId)),
    ).toEqual([]);
  });

  describe('getProviderContents', () => {
    const NETFLIX = 8;
    const watchProviders = (
      kind: 'flatrate' | 'rent',
      ...providerIds: number[]
    ) => ({
      [kind]: providerIds.map((provider_id) => ({
        provider_id,
        provider_name: `provider ${provider_id}`,
        logo_path: '/logo.png',
      })),
    });
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    it('구독으로 제공되는 색인 가능한 작품만 평가 수 순서로 돌려줘야 한다', async () => {
      const fixtures = createIntegrationFixtures(dataSource);
      const common = {
        posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
        releaseDate: new Date('2010-01-01T00:00:00.000Z'),
        watchProviders: watchProviders('flatrate', 97, NETFLIX),
      };
      await fixtures.content({
        ...common,
        tmdbId: 1,
        voteCount: 10,
        updatedAt: daysAgo(36),
      });
      await fixtures.content({ ...common, tmdbId: 2, voteCount: 9000 });
      await fixtures.content({
        ...common,
        tmdbId: 3,
        voteCount: 500,
        releaseDate: daysAgo(30),
      });
      // 아래 작품은 각각 한 조건씩 어긋난다.
      const excluded = [
        { watchProviders: watchProviders('rent', NETFLIX) },
        { watchProviders: watchProviders('flatrate', 97) },
        { contentType: 'tv' },
        { adult: true },
        { overview: ' ' },
        { posterUrl: undefined },
        { releaseDate: daysAgo(-30) },
        { updatedAt: daysAgo(38) },
      ];
      for (const [index, override] of excluded.entries()) {
        await fixtures.content({
          ...common,
          tmdbId: 100 + index,
          voteCount: 99_999,
          ...override,
        });
      }

      const result = await indexingService.getProviderContents(
        NETFLIX,
        'movie',
      );

      expect(result.popular.map(({ tmdbId }) => tmdbId)).toEqual([2, 3, 1]);
      expect(result.recent.map(({ tmdbId }) => tmdbId)).toEqual([3]);
      expect(result.popular[0]).toEqual({
        tmdbId: 2,
        contentType: 'movie',
        title: expect.any(String) as string,
        posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
        releaseDate: '2010-01-01',
        voteAverage: 8.1,
        genreIds: [18],
      });
    });
  });
});
