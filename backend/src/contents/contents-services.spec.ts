import { PersonCatalogService } from './services/person-catalog.service';
import { ContentDiscoveryService } from './services/content-discovery.service';
import { AdultContentService } from './services/adult-content.service';
import { ContentCatalogService } from './services/content-catalog.service';
import { ContentIndexingService } from './services/content-indexing.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ExternalApiUnavailableException } from '../common/external-api-error.util';
import { Content } from './content.entity';
import {
  TmdbNotFoundError,
  TmdbService,
} from '../integrations/tmdb/tmdb.service';
import { RevalidateService } from '../integrations/frontend-cache/revalidate.service';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const unavailable = (status: 502 | 504) =>
  new ExternalApiUnavailableException('TMDB 일시 오류', status, {
    service: 'TMDB',
    message: 'fixture',
  });

const tmdbPerson = ({
  detail = { id: 1, name: '인물' },
  credits = { cast: [], crew: [] },
}: {
  detail?: object;
  credits?: object;
}) => ({ detail, credits });

describe('콘텐츠 책임별 서비스 계약', () => {
  let catalogService: ContentCatalogService;
  let indexingService: ContentIndexingService;
  let adultService: AdultContentService;
  let discoveryService: ContentDiscoveryService;
  let personService: PersonCatalogService;

  const mockQueryBuilder = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: jest.fn(),
    getRawOne: jest.fn().mockResolvedValue(undefined),
    getRawMany: jest.fn(),
  };

  const mockContentRepo = {
    findOne: jest.fn(),
    find: jest.fn(),
    findAndCount: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
  };

  const mockTmdbService = {
    getDetails: jest.fn(),
    searchMulti: jest.fn(),
    searchByType: jest.fn(),
    discoverByFilters: jest.fn(),
    getPerson: jest.fn(),
    getPersonCredits: jest.fn(),
  };

  const mockRevalidateService = {
    revalidatePath: jest.fn().mockResolvedValue(undefined),
    revalidatePaths: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PersonCatalogService,
        ContentDiscoveryService,
        AdultContentService,
        ContentCatalogService,
        ContentIndexingService,
        { provide: getRepositoryToken(Content), useValue: mockContentRepo },
        { provide: TmdbService, useValue: mockTmdbService },
        { provide: RevalidateService, useValue: mockRevalidateService },
      ],
    }).compile();

    catalogService = module.get(ContentCatalogService);
    indexingService = module.get(ContentIndexingService);
    adultService = module.get(AdultContentService);
    discoveryService = module.get(ContentDiscoveryService);
    personService = module.get(PersonCatalogService);

    mockContentRepo.find.mockResolvedValue([]);
    mockContentRepo.createQueryBuilder.mockReturnValue(mockQueryBuilder);
    mockQueryBuilder.getRawOne.mockResolvedValue(undefined);
    mockQueryBuilder.getRawMany.mockResolvedValue([]);
    mockQueryBuilder.getMany.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findOrFetchByTmdbId', () => {
    it('DB에 캐시된 콘텐츠가 있으면 반환해야 한다', async () => {
      const cachedContent = {
        id: 1,
        tmdbId: 123,
        contentType: 'movie',
        title: 'Cached Movie',
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);

      const result = await catalogService.findOrFetchByTmdbId(123, 'movie');

      expect(result).toEqual(cachedContent);
      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
    });

    it('TMDB에 실제로 없는 작품은 404로, 일시 오류는 그대로 전달해야 한다', async () => {
      const failure = unavailable(502);
      mockContentRepo.findOne.mockResolvedValue(null);
      mockTmdbService.getDetails
        .mockRejectedValueOnce(new TmdbNotFoundError('/movie/404404'))
        .mockRejectedValueOnce(failure);

      await expect(
        catalogService.findOrFetchByTmdbId(404404, 'movie'),
      ).rejects.toThrow(NotFoundException);
      await expect(
        catalogService.findOrFetchByTmdbId(404404, 'movie'),
      ).rejects.toBe(failure);
    });

    it('DB에 없으면 TMDB에서 가져와 저장해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 123,
        title: 'New Movie',
        original_title: 'New Movie Original',
        poster_path: '/poster.jpg',
        backdrop_path: '/backdrop.jpg',
        overview: 'A great movie',
        release_date: '2024-01-15',
        vote_average: 8.5,
        vote_count: 5000,
        genres: [{ id: 28, name: 'Action' }],
        runtime: 120,
        credits: { cast: [] },
        'watch/providers': {
          results: {
            KR: {
              flatrate: [
                {
                  provider_id: 8,
                  provider_name: 'Netflix',
                  logo_path: '/netflix.jpg',
                },
              ],
            },
          },
        },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      const savedContent = { id: 1, tmdbId: 123, title: 'New Movie' };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockResolvedValue(savedContent);

      const result = await catalogService.findOrFetchByTmdbId(123, 'movie');

      expect(mockTmdbService.getDetails).toHaveBeenCalledWith(123, 'movie');
      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tmdbId: 123,
          contentType: 'movie',
          title: 'New Movie',
          voteCount: 5000,
        }),
      );
      expect(mockContentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          watchProviders: {
            flatrate: [
              {
                provider_id: 8,
                provider_name: 'Netflix',
                logo_path: '/netflix.jpg',
              },
            ],
          },
          credits: [],
        }),
      );
      expect(result).toEqual(savedContent);
    });
  });

  describe('searchContents', () => {
    it('채팅 검색의 AbortSignal을 TMDB 요청에 전달해야 한다', async () => {
      const controller = new AbortController();
      const searchResult = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockTmdbService.searchByType.mockResolvedValue(searchResult);

      await discoveryService.searchContents(
        '테스트',
        'movie',
        1,
        controller.signal,
      );

      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        '테스트',
        'movie',
        1,
        controller.signal,
      );
    });

    it('type이 지정되지 않으면 person, movie, tv에 대해 searchByType을 호출해야 한다', async () => {
      const personResult = {
        page: 1,
        total_pages: 1,
        total_results: 2,
        results: [{ id: 1, media_type: 'person' }],
      };
      const movieResult = {
        page: 1,
        total_pages: 2,
        total_results: 5,
        results: [{ id: 2, media_type: 'movie' }],
      };
      const tvResult = {
        page: 1,
        total_pages: 1,
        total_results: 3,
        results: [{ id: 3, media_type: 'tv' }],
      };

      mockTmdbService.searchByType
        .mockResolvedValueOnce(personResult)
        .mockResolvedValueOnce(movieResult)
        .mockResolvedValueOnce(tvResult);

      const result = await discoveryService.searchContents('test');

      expect(mockTmdbService.searchByType).toHaveBeenCalledTimes(3);
      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'person',
        1,
      );
      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'movie',
        1,
      );
      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'tv',
        1,
      );
      expect(result.page).toBe(1);
      expect(result.total_pages).toBe(2); // max(2, 1)
      expect((result as { personTotal: number }).personTotal).toBe(2);
      expect((result as { contentTotal: number }).contentTotal).toBe(8); // 5 + 3
      expect(result.total_results).toBe(10); // 2 + 5 + 3
      expect(result.results).toHaveLength(3);
    });

    it('type이 지정되면 searchByType을 호출해야 한다', async () => {
      const searchResult = {
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [],
      };
      mockTmdbService.searchByType.mockResolvedValue(searchResult);

      const result = await discoveryService.searchContents('test', 'movie', 2);

      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'movie',
        2,
      );
      expect(result).toEqual(searchResult);
    });
  });

  describe('getContentDetail', () => {
    it('tmdbId가 양수가 아니면 TMDB 호출 전에 BadRequestException을 던져야 한다', async () => {
      await expect(catalogService.getContentDetail(0, 'movie')).rejects.toThrow(
        BadRequestException,
      );

      expect(mockContentRepo.findOne).not.toHaveBeenCalled();
      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
    });

    it('tmdbId가 허용 범위를 넘으면 TMDB 호출 전에 BadRequestException을 던져야 한다', async () => {
      await expect(
        catalogService.getContentDetail(20_000_001, 'movie'),
      ).rejects.toThrow(BadRequestException);

      expect(mockContentRepo.findOne).not.toHaveBeenCalled();
      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
    });

    it('캐시 미스 시 TMDB에서 가져와 DB에 저장하고 추가 정보를 포함해야 한다', async () => {
      const tmdbData = {
        id: 456,
        title: 'Detail Movie',
        original_title: 'Detail Movie',
        poster_path: '/poster.jpg',
        backdrop_path: null,
        overview: 'Description',
        release_date: '2024-06-01',
        vote_average: 7.2,
        genres: [{ id: 18, name: 'Drama' }],
        runtime: 95,
        credits: {
          cast: [
            {
              id: 1,
              name: 'Actor 1',
              character: 'Role 1',
              profile_path: '/a1.jpg',
              order: 0,
            },
          ],
        },
        'watch/providers': {
          results: {
            KR: {
              flatrate: [
                {
                  provider_id: 8,
                  provider_name: 'Netflix',
                  logo_path: '/nf.jpg',
                },
              ],
            },
          },
        },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      // 첫번째 findOne: TTL 캐시 확인 (미스)
      // 두번째 findOne: upsertFromTmdb 내부
      mockContentRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      const savedContent = {
        id: 2,
        tmdbId: 456,
        contentType: 'movie',
        title: 'Detail Movie',
      };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockResolvedValue(savedContent);

      const result = await catalogService.getContentDetail(456, 'movie');

      expect(mockTmdbService.getDetails).toHaveBeenCalledWith(456, 'movie');
      expect(result.watchProviders).toEqual(
        tmdbData['watch/providers'].results.KR,
      );
      expect(result.credits).toHaveLength(1);
      expect(result.tmdbId).toBe(456);
    });

    it('TTL 이내 캐시가 있으면 TMDB 호출 없이 DB 캐시를 반환해야 한다', async () => {
      const cachedContent = {
        id: 2,
        tmdbId: 456,
        contentType: 'movie',
        title: 'Cached Movie',
        updatedAt: new Date(), // 방금 업데이트됨 (TTL 이내)
        watchProviders: { flatrate: [{ provider_id: 8 }] },
        credits: [{ id: 1, name: 'Actor 1' }],
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);

      const result = await catalogService.getContentDetail(456, 'movie');

      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
      expect(result.tmdbId).toBe(456);
      expect(result.watchProviders).toEqual(cachedContent.watchProviders);
      expect(result.credits).toEqual(cachedContent.credits);
    });

    it('sitemap 품질 판정을 통과한 콘텐츠는 searchIndexable이 true여야 한다', async () => {
      const cachedContent = {
        id: 20,
        tmdbId: 456,
        contentType: 'movie',
        title: 'Indexable Movie',
        overview: '색인 가치가 있는 줄거리',
        posterUrl: '/poster.jpg',
        releaseDate: new Date('2026-01-01'),
        adult: false,
        voteCount: 100,
        updatedAt: new Date(),
        watchProviders: null,
        credits: [],
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);
      mockQueryBuilder.getRawOne.mockResolvedValue({ id: '20' });

      const result = await catalogService.getContentDetail(456, 'movie');

      expect(result.searchIndexable).toBe(true);
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.id = :contentId',
        { contentId: 20 },
      );
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(1);
    });

    it('sitemap 품질 판정을 통과하지 못한 콘텐츠는 searchIndexable이 false여야 한다', async () => {
      const cachedContent = {
        id: 21,
        tmdbId: 457,
        contentType: 'movie',
        title: 'Thin Movie',
        overview: '',
        posterUrl: '/poster.jpg',
        releaseDate: new Date('2026-01-01'),
        adult: false,
        voteCount: 0,
        updatedAt: new Date(),
        watchProviders: null,
        credits: [],
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);
      mockQueryBuilder.getRawOne.mockResolvedValue(undefined);

      const result = await catalogService.getContentDetail(457, 'movie');

      expect(result.searchIndexable).toBe(false);
    });

    it('30일을 넘긴 작품은 캐시를 즉시 반환하고 백그라운드에서 갱신해야 한다', async () => {
      const expiredContent = {
        id: 3,
        tmdbId: 789,
        contentType: 'movie',
        title: 'Old Title',
        updatedAt: new Date(Date.now() - 31 * DAY_MS),
        watchProviders: { flatrate: [] },
        credits: [],
      };
      mockContentRepo.findOne
        .mockResolvedValueOnce(expiredContent)
        .mockResolvedValueOnce(expiredContent);

      const tmdbData = {
        id: 789,
        title: 'Updated Movie',
        original_title: 'Updated Movie',
        poster_path: '/new-poster.jpg',
        backdrop_path: null,
        overview: 'Updated desc',
        release_date: '2024-03-01',
        vote_average: 8.0,
        genres: [],
        runtime: 100,
        credits: { cast: [{ id: 10, name: 'New Actor' }] },
        'watch/providers': {
          results: {
            KR: { flatrate: [{ provider_id: 337, provider_name: 'Disney+' }] },
          },
        },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);
      mockContentRepo.save.mockImplementation((c: any) => Promise.resolve(c));

      const result = await catalogService.getContentDetail(789, 'movie');

      expect(result.title).toBe('Old Title');
      expect(result.watchProviders).toEqual(expiredContent.watchProviders);
      expect(result.credits).toEqual(expiredContent.credits);

      // 백그라운드 갱신이 비동기로 실행됨 (await 없이)
      await new Promise((r) => setTimeout(r, 10));
      expect(mockTmdbService.getDetails).toHaveBeenCalledWith(789, 'movie');
    });

    it('watchProviders가 null이어도 credits가 있으면 상세 캐시로 반환해야 한다', async () => {
      const cachedContent = {
        id: 4,
        tmdbId: 100,
        contentType: 'movie',
        title: 'No Korean Provider',
        updatedAt: new Date(),
        watchProviders: null,
        credits: [],
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);

      const result = await catalogService.getContentDetail(100, 'movie');

      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
      expect(result.watchProviders).toBeNull();
      expect(result.credits).toEqual([]);
    });

    it('credits가 null인 기존 콘텐츠는 TMDB 상세 보강을 시도해야 한다', async () => {
      const partialCache = {
        id: 4,
        tmdbId: 100,
        contentType: 'movie',
        title: 'Partial Cache',
        updatedAt: new Date(),
        watchProviders: null,
        credits: null,
      };
      mockContentRepo.findOne
        .mockResolvedValueOnce(partialCache)
        .mockResolvedValueOnce(partialCache);

      const tmdbData = {
        id: 100,
        title: 'Partial Cache',
        original_title: 'Partial Cache',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);
      mockContentRepo.save.mockImplementation((c: any) => Promise.resolve(c));

      await catalogService.getContentDetail(100, 'movie');

      expect(mockTmdbService.getDetails).toHaveBeenCalledWith(100, 'movie');
    });

    it('기존 콘텐츠 상세 보강이 실패하면 404 대신 DB 콘텐츠를 반환해야 한다', async () => {
      const partialCache = {
        id: 4,
        tmdbId: 100,
        contentType: 'movie',
        title: 'Partial Cache',
        updatedAt: new Date(),
        watchProviders: null,
        credits: null,
      };
      mockContentRepo.findOne.mockResolvedValueOnce(partialCache);
      mockTmdbService.getDetails.mockRejectedValue(new Error('TMDB timeout'));

      const result = await catalogService.getContentDetail(100, 'movie');

      expect(result.title).toBe('Partial Cache');
      expect(result.watchProviders).toBeNull();
      expect(result.credits).toEqual([]);
    });

    it('TMDB가 데이터를 반환하지 않으면 NotFoundException을 던져야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);
      mockTmdbService.getDetails.mockResolvedValue({});

      await expect(
        catalogService.getContentDetail(999, 'movie'),
      ).rejects.toThrow(NotFoundException);
    });

    it('최근 존재하지 않는 것으로 확인한 콘텐츠는 짧은 시간 동안 TMDB를 재호출하지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);
      mockTmdbService.getDetails.mockRejectedValueOnce(
        new TmdbNotFoundError('/movie/404404'),
      );

      await expect(
        catalogService.getContentDetail(404404, 'movie'),
      ).rejects.toThrow(NotFoundException);
      await expect(
        catalogService.getContentDetail(404404, 'movie'),
      ).rejects.toThrow(NotFoundException);

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
    });

    it('TMDB 일시 오류는 없는 콘텐츠로 답하거나 기억하지 않아야 한다', async () => {
      const failure = unavailable(504);
      mockContentRepo.findOne.mockResolvedValue(null);
      mockTmdbService.getDetails.mockRejectedValue(failure);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          catalogService.getContentDetail(505505, 'movie'),
        ).rejects.toBe(failure);
      }

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(2);
      expect(catalogService.missingDetailCacheSize()).toBe(0);
    });
  });

  describe('저장된 작품 갱신', () => {
    const stored = (ageMs: number, overrides: Partial<Content> = {}) => ({
      id: 5,
      tmdbId: 555,
      contentType: 'movie',
      title: '저장된 제목',
      updatedAt: new Date(Date.now() - ageMs),
      watchProviders: null,
      credits: [],
      ...overrides,
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    const read = () => catalogService.getContentDetail(555, 'movie');
    const requestRefresh = () =>
      catalogService.refreshStaleDetail(555, 'movie');

    beforeEach(() => {
      mockTmdbService.getDetails.mockReset();
      mockTmdbService.getDetails.mockResolvedValue({
        id: 555,
        title: '저장된 제목',
      });
      mockContentRepo.findOne.mockReset();
      mockContentRepo.save.mockReset();
      mockContentRepo.save.mockImplementation((content: Content) =>
        Promise.resolve(content),
      );
    });

    it('72시간~30일 사이의 작품은 조회만으로 갱신하지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(29 * DAY_MS));

      await expect(read()).resolves.toMatchObject({ title: '저장된 제목' });
      await settle();

      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
    });

    it('갱신 요청은 72시간을 넘긴 작품만 TMDB에서 다시 받아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(71 * HOUR_MS));
      await requestRefresh();
      await settle();
      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();

      mockContentRepo.findOne.mockResolvedValue(stored(73 * HOUR_MS));
      await requestRefresh();
      await settle();
      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
      expect(mockContentRepo.save).toHaveBeenCalled();
    });

    it('저장되지 않은 작품의 갱신 요청은 TMDB를 부르거나 저장하지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      await requestRefresh();
      await settle();

      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
      expect(mockContentRepo.save).not.toHaveBeenCalled();
    });

    it('갱신 요청은 유효하지 않은 ID를 DB 조회 전에 거부해야 한다', async () => {
      await expect(
        catalogService.refreshStaleDetail(0, 'movie'),
      ).rejects.toThrow(BadRequestException);
      expect(mockContentRepo.findOne).not.toHaveBeenCalled();
    });

    it('갱신 요청은 TMDB를 기다리지 않고, 갱신 중인 작품을 다시 받지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(31 * DAY_MS));
      mockTmdbService.getDetails.mockReturnValue(new Promise(() => undefined));

      await requestRefresh();
      await requestRefresh();
      await read();

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
    });

    it('받은 정보가 그대로여도 확인한 시각을 저장해야 한다', async () => {
      const content = stored(31 * DAY_MS);
      mockContentRepo.findOne.mockResolvedValue(content);
      const before = Date.now();

      await catalogService.refetchByTmdbId(555, 'movie');

      const [saved] = mockContentRepo.save.mock.lastCall as [Content];
      expect(saved.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('TMDB에서 삭제된 작품은 저장된 정보를 보여 주되 72시간 동안 다시 묻지 않아야 한다', async () => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      try {
        mockContentRepo.findOne.mockResolvedValue(stored(31 * DAY_MS));
        mockTmdbService.getDetails.mockRejectedValue(
          new TmdbNotFoundError('/movie/555'),
        );

        for (let count = 0; count < 3; count += 1) {
          await expect(read()).resolves.toMatchObject({ title: '저장된 제목' });
          await requestRefresh();
          await settle();
        }
        expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
        // 제공 정보가 최신인 것처럼 보이지 않게 확인 시각은 남기지 않는다.
        expect(mockContentRepo.save).not.toHaveBeenCalled();

        clock.mockReturnValue(now + 72 * HOUR_MS);
        await read();
        await settle();
        expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    });

    it('상세가 비어 있는 작품도 TMDB에서 삭제됐으면 조회마다 다시 묻지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(0, { credits: null }));
      mockTmdbService.getDetails.mockRejectedValue(
        new TmdbNotFoundError('/movie/555'),
      );

      for (let count = 0; count < 3; count += 1) {
        await expect(read()).resolves.toMatchObject({
          title: '저장된 제목',
          credits: [],
        });
      }

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
    });

    it('일시 오류는 삭제된 작품으로 기억하지 않아야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(31 * DAY_MS));
      mockTmdbService.getDetails.mockRejectedValue(unavailable(502));

      await read();
      await settle();
      await read();
      await settle();

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(2);
      expect(catalogService.removedDetailCacheSize()).toBe(0);
    });

    it('직접 다시 받기는 삭제로 기억한 작품도 요청하고, 찾으면 기억을 지워야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(stored(2 * DAY_MS));
      mockTmdbService.getDetails.mockRejectedValueOnce(
        new TmdbNotFoundError('/movie/555'),
      );
      await expect(
        catalogService.refetchByTmdbId(555, 'movie'),
      ).rejects.toThrow(NotFoundException);
      expect(catalogService.removedDetailCacheSize()).toBe(1);

      await catalogService.refetchByTmdbId(555, 'movie');

      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(2);
      expect(catalogService.removedDetailCacheSize()).toBe(0);
    });

    it('삭제된 작품은 1만 건까지만 기억하고 오래된 것부터 빼야 한다', async () => {
      mockTmdbService.getDetails.mockRejectedValue(
        new TmdbNotFoundError('/movie/1'),
      );
      const refetch = (tmdbId: number) =>
        catalogService.refetchByTmdbId(tmdbId, 'movie').catch(() => undefined);
      for (let tmdbId = 1; tmdbId <= 10_001; tmdbId += 1) await refetch(tmdbId);
      expect(catalogService.removedDetailCacheSize()).toBe(10_000);

      mockTmdbService.getDetails.mockClear();
      mockContentRepo.findOne.mockResolvedValue(stored(31 * DAY_MS));
      await catalogService.getContentDetail(2, 'movie');
      expect(mockTmdbService.getDetails).not.toHaveBeenCalled();
      await catalogService.getContentDetail(1, 'movie');
      expect(mockTmdbService.getDetails).toHaveBeenCalledTimes(1);
      await settle();
    });
  });

  describe('findOrFetchByTmdbId - TV 콘텐츠', () => {
    it('name과 first_air_date를 사용하여 TV 콘텐츠를 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tvData = {
        id: 456,
        name: 'TV Show',
        original_name: 'TV Show Original',
        poster_path: '/show.jpg',
        backdrop_path: null,
        overview: 'A TV show',
        first_air_date: '2023-09-01',
        vote_average: 7.0,
        genres: [{ id: 18, name: 'Drama' }],
        episode_run_time: [45],
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tvData);

      const savedContent = {
        id: 5,
        tmdbId: 456,
        title: 'TV Show',
        contentType: 'tv',
      };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockResolvedValue(savedContent);

      const result = await catalogService.findOrFetchByTmdbId(456, 'tv');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          tmdbId: 456,
          contentType: 'tv',
          title: 'TV Show',
        }),
      );
      expect(result).toEqual(savedContent);
    });

    it('TV에 직접 runtime이 없으면 episode_run_time을 사용해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tvData = {
        id: 789,
        name: 'Another Show',
        original_name: 'Another Show',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        first_air_date: '2022-01-01',
        vote_average: 6.5,
        genres: [],
        runtime: null,
        episode_run_time: [30, 35],
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tvData);

      const savedContent = { id: 6, tmdbId: 789 };
      mockContentRepo.create.mockImplementation((data: any) => data);
      mockContentRepo.save.mockResolvedValue(savedContent);

      await catalogService.findOrFetchByTmdbId(789, 'tv');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ runtime: 30 }),
      );
    });
  });

  describe('getPersonDetail', () => {
    it('TMDB에서 받은 인물 상세를 돌려줘야 한다', async () => {
      const personData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ detail: personData }),
      );

      const result = await personService.getPersonDetail(17419);

      expect(mockTmdbService.getPerson).toHaveBeenCalledWith(17419);
      expect(result).toEqual(personData);
    });

    it('TMDB 인물 상세가 404이면 NotFoundException으로 변환해야 한다', async () => {
      mockTmdbService.getPerson.mockRejectedValueOnce(
        new TmdbNotFoundError('/person/1682487'),
      );

      await expect(personService.getPersonDetail(1682487)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('TMDB 인물 상세의 일시 오류는 cache가 없으면 그대로 전달해야 한다', async () => {
      const error = unavailable(502);
      mockTmdbService.getPerson.mockRejectedValueOnce(error);

      await expect(personService.getPersonDetail(17419)).rejects.toBe(error);
    });

    it('타임아웃이면 만료된 stale cache를 반환해야 한다', async () => {
      const personData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockTmdbService.getPerson.mockResolvedValueOnce(
        tmdbPerson({ detail: personData }),
      );
      await personService.getPersonDetail(17419);

      const detailCache = (
        personService as unknown as {
          personDetailCache: Map<
            number,
            { data: typeof personData; expiresAt: number }
          >;
        }
      ).personDetailCache;
      const cached = detailCache.get(17419);
      if (cached) cached.expiresAt = Date.now() - 1000;

      mockTmdbService.getPerson.mockRejectedValueOnce(unavailable(504));

      const result = await personService.getPersonDetail(17419);

      expect(result).toEqual(personData);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(2);
    });

    it('연결 실패면 만료된 stale cache를 반환해야 한다', async () => {
      const personData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockTmdbService.getPerson.mockResolvedValueOnce(
        tmdbPerson({ detail: personData }),
      );
      await personService.getPersonDetail(17419);

      const detailCache = (
        personService as unknown as {
          personDetailCache: Map<
            number,
            { data: typeof personData; expiresAt: number }
          >;
        }
      ).personDetailCache;
      const cached = detailCache.get(17419);
      if (cached) cached.expiresAt = Date.now() - 1000;

      mockTmdbService.getPerson.mockRejectedValueOnce(unavailable(502));

      const result = await personService.getPersonDetail(17419);

      expect(result).toEqual(personData);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(2);
    });
  });

  describe('인물 상세와 출연작을 함께 받기', () => {
    const detail = { id: 5, name: '배우' };
    const credits = { cast: [{ id: 1, media_type: 'movie' }], crew: [] };

    it('동시에 조회하면 TMDB 요청 하나를 함께 써야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([]);
      mockTmdbService.getPerson.mockResolvedValue({ detail, credits });

      const results = await Promise.all([
        personService.getPersonDetail(5),
        personService.getPersonCredits(5),
        personService.getPersonDetail(5),
      ]);

      expect(results).toEqual([detail, credits, detail]);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(1);
    });

    it('한쪽을 조회하면 다른 쪽도 cache에서 답해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([]);
      mockTmdbService.getPerson.mockResolvedValue({ detail, credits });

      await personService.getPersonCredits(5);

      expect(await personService.getPersonDetail(5)).toEqual(detail);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(1);
    });

    it('실패한 요청은 함께 기다린 조회에만 전하고 다음 조회에서 다시 요청해야 한다', async () => {
      const error = unavailable(504);
      mockTmdbService.getPerson.mockRejectedValueOnce(error);

      const failed = await Promise.allSettled([
        personService.getPersonDetail(5),
        personService.getPersonCredits(5),
      ]);
      expect(failed).toEqual([
        { status: 'rejected', reason: error },
        { status: 'rejected', reason: error },
      ]);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(1);

      mockTmdbService.getPerson.mockResolvedValue({ detail, credits });
      expect(await personService.getPersonDetail(5)).toEqual(detail);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(2);
    });
  });

  describe('getPersonCredits', () => {
    it('TMDB 인물 크레딧이 404이면 NotFoundException으로 변환해야 한다', async () => {
      mockTmdbService.getPerson.mockRejectedValueOnce(
        new TmdbNotFoundError('/person/1682487'),
      );

      await expect(personService.getPersonCredits(1682487)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('TMDB 인물 크레딧의 일시 오류는 cache가 없으면 그대로 전달해야 한다', async () => {
      const error = unavailable(502);
      mockTmdbService.getPerson.mockRejectedValueOnce(error);

      await expect(personService.getPersonCredits(17419)).rejects.toBe(error);
    });

    it('차단 콘텐츠를 partial index 조건과 같은 리터럴로 조회하고 캐시해야 한다', async () => {
      const creditsData = {
        cast: [
          {
            id: 1,
            media_type: 'movie',
            title: 'Blocked Movie',
            release_date: '2024-01-01',
            vote_average: 7.0,
          },
          {
            id: 2,
            media_type: 'movie',
            title: 'Visible Movie',
            release_date: '2023-01-01',
            vote_average: 8.0,
          },
        ],
        crew: [],
      };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ credits: creditsData }),
      );
      mockQueryBuilder.getRawMany.mockResolvedValue([
        { tmdbId: 1, contentType: 'movie' },
      ]);

      const firstResult = await personService.getPersonCredits(17419);
      const secondResult = await personService.getPersonCredits(17419);

      expect(mockContentRepo.createQueryBuilder).toHaveBeenCalledWith(
        'content',
      );
      expect(mockQueryBuilder.select).toHaveBeenCalledWith(
        'content.tmdbId',
        'tmdbId',
      );
      expect(mockQueryBuilder.addSelect).toHaveBeenCalledWith(
        'content.contentType',
        'contentType',
      );
      expect(mockQueryBuilder.where).toHaveBeenCalledWith(
        'content.adult = true',
      );
      expect(mockQueryBuilder.where.mock.calls[0]).toHaveLength(1);
      expect(mockQueryBuilder.getRawMany).toHaveBeenCalledTimes(1);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(1);
      expect(firstResult.cast.map((item) => item.id)).toEqual([2]);
      expect(secondResult.cast.map((item) => item.id)).toEqual([2]);
    });

    it('movie/tv로 필터링하고 날짜 내림차순으로 정렬해야 한다', async () => {
      const creditsData = {
        cast: [
          {
            id: 1,
            media_type: 'movie',
            title: 'Old Movie',
            release_date: '2010-05-01',
            vote_average: 7.0,
          },
          {
            id: 2,
            media_type: 'tv',
            name: 'New Show',
            first_air_date: '2024-01-15',
            vote_average: 8.5,
          },
          {
            id: 3,
            media_type: 'movie',
            title: 'No Date Movie',
            vote_average: 6.0,
          },
        ],
        crew: [
          {
            id: 4,
            media_type: 'movie',
            title: 'Directed Movie',
            release_date: '2020-06-01',
            job: 'Director',
            vote_average: 7.5,
          },
        ],
      };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ credits: creditsData }),
      );

      const result = await personService.getPersonCredits(17419);

      expect(mockTmdbService.getPerson).toHaveBeenCalledWith(17419);
      // cast should be sorted: 2024 > 2010 > no date
      expect(result.cast).toHaveLength(3);
      expect(result.cast[0].id).toBe(2); // 2024
      expect(result.cast[1].id).toBe(1); // 2010
      expect(result.cast[2].id).toBe(3); // no date (last)
      // crew
      expect(result.crew).toHaveLength(1);
      expect(result.crew[0].id).toBe(4);
    });

    it('크레딧에서 movie/tv가 아닌 미디어 타입을 제외해야 한다', async () => {
      const creditsData = {
        cast: [
          {
            id: 1,
            media_type: 'movie',
            title: 'A Movie',
            release_date: '2020-01-01',
            vote_average: 7.0,
          },
          { id: 2, media_type: 'person', name: 'Someone', vote_average: 0 },
        ],
        crew: [],
      };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ credits: creditsData }),
      );

      const result = await personService.getPersonCredits(100);

      expect(result.cast).toHaveLength(1);
      expect(result.cast[0].media_type).toBe('movie');
    });

    it('크레딧 타임아웃이면 만료된 stale cache를 사용해야 한다', async () => {
      const creditsData = {
        cast: [
          {
            id: 1,
            media_type: 'movie',
            title: 'A Movie',
            release_date: '2020-01-01',
            vote_average: 7.0,
          },
        ],
        crew: [],
      };

      mockContentRepo.find.mockResolvedValue([]);
      mockTmdbService.getPerson.mockResolvedValueOnce(
        tmdbPerson({ credits: creditsData }),
      );
      await personService.getPersonCredits(100);

      const creditsCache = (
        personService as unknown as {
          personCreditsCache: Map<
            number,
            { data: typeof creditsData; expiresAt: number }
          >;
        }
      ).personCreditsCache;
      const cached = creditsCache.get(100);
      if (cached) cached.expiresAt = Date.now() - 1000;

      mockTmdbService.getPerson.mockRejectedValueOnce(unavailable(504));

      const result = await personService.getPersonCredits(100);

      expect(result.cast).toHaveLength(1);
      expect(result.cast[0].id).toBe(1);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(2);
    });

    it('크레딧 연결 실패면 만료된 stale cache를 사용해야 한다', async () => {
      const creditsData = {
        cast: [
          {
            id: 1,
            media_type: 'movie',
            title: 'A Movie',
            release_date: '2020-01-01',
            vote_average: 7.0,
          },
        ],
        crew: [],
      };

      mockContentRepo.find.mockResolvedValue([]);
      mockTmdbService.getPerson.mockResolvedValueOnce(
        tmdbPerson({ credits: creditsData }),
      );
      await personService.getPersonCredits(100);

      const creditsCache = (
        personService as unknown as {
          personCreditsCache: Map<
            number,
            { data: typeof creditsData; expiresAt: number }
          >;
        }
      ).personCreditsCache;
      const cached = creditsCache.get(100);
      if (cached) cached.expiresAt = Date.now() - 1000;

      mockTmdbService.getPerson.mockRejectedValueOnce(unavailable(502));

      const result = await personService.getPersonCredits(100);

      expect(result.cast).toHaveLength(1);
      expect(result.cast[0].id).toBe(1);
      expect(mockTmdbService.getPerson).toHaveBeenCalledTimes(2);
    });
  });

  describe('discoverContents', () => {
    it('올바른 파라미터로 discoverByFilters를 호출해야 한다', async () => {
      const discoverResult = {
        page: 1,
        total_pages: 5,
        total_results: 100,
        results: [],
      };
      mockTmdbService.discoverByFilters.mockResolvedValue(discoverResult);

      const result = await discoveryService.discoverContents('tv', {
        genres: '18',
        providers: '8',
        year: 2024,
        page: 3,
      });

      expect(mockTmdbService.discoverByFilters).toHaveBeenCalledWith('tv', {
        genres: '18',
        watchProviders: '8',
        year: 2024,
        page: 3,
      });
      expect(result).toEqual(discoverResult);
    });

    it('기본 파라미터 없이 호출해도 정상 동작해야 한다', async () => {
      const discoverResult = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockTmdbService.discoverByFilters.mockResolvedValue(discoverResult);

      const result = await discoveryService.discoverContents('movie', {});

      expect(mockTmdbService.discoverByFilters).toHaveBeenCalledWith('movie', {
        genres: undefined,
        watchProviders: '8|1883|337|97|1881|356|350|119',
        year: undefined,
        sort: undefined,
        page: undefined,
      });
      expect(result).toEqual(discoverResult);
    });

    it('OTT를 명시 선택하지 않으면 지원 provider 목록으로 기본 탐색해야 한다', async () => {
      const discoverResult = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockTmdbService.discoverByFilters.mockResolvedValue(discoverResult);

      await discoveryService.discoverContents('movie', {
        sort: 'primary_release_date.desc',
      });

      expect(mockTmdbService.discoverByFilters).toHaveBeenCalledWith('movie', {
        genres: undefined,
        watchProviders: '8|1883|337|97|1881|356|350|119',
        year: undefined,
        sort: 'primary_release_date.desc',
        page: undefined,
      });
    });
  });

  describe('findOrFetchByTmdbId - GENRE_NAME_MAP 적용', () => {
    it('TMDB 장르 id에 대해 한글명으로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 999,
        title: 'Genre Test Movie',
        original_title: 'Genre Test Movie',
        poster_path: null,
        backdrop_path: null,
        overview: 'Test',
        release_date: '2024-01-01',
        vote_average: 7.0,
        genres: [
          { id: 28, name: 'Action' },
          { id: 18, name: 'Drama' },
          { id: 9999, name: 'Unknown Genre' },
        ],
        runtime: 120,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      const savedContent = { id: 10, tmdbId: 999, title: 'Genre Test Movie' };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockResolvedValue(savedContent);

      await catalogService.findOrFetchByTmdbId(999, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          genres: [
            { id: 28, name: '액션' },
            { id: 18, name: '드라마' },
            { id: 9999, name: 'Unknown Genre' },
          ],
        }),
      );
    });

    it('GENRE_NAME_MAP에 없는 장르는 TMDB 원본 이름을 사용해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 888,
        title: 'Unknown Genre Movie',
        original_title: 'Unknown Genre Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [{ id: 99999, name: 'Exotic Genre' }],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation((data: any) => data);
      mockContentRepo.save.mockImplementation((data: any) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(888, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          genres: [{ id: 99999, name: 'Exotic Genre' }],
        }),
      );
    });
  });

  describe('mapTmdbToContent - voteCount 매핑', () => {
    it('TMDB vote_count가 있으면 voteCount로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 777,
        title: 'Vote Count Movie',
        original_title: 'Vote Count Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: 7.5,
        vote_count: 12000,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation(
        (data: Partial<Content>) => data,
      );
      mockContentRepo.save.mockImplementation((data: Partial<Content>) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(777, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          voteCount: 12000,
        }),
      );
    });

    it('TMDB vote_count가 없으면 기본값 0으로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 778,
        title: 'No Vote Count Movie',
        original_title: 'No Vote Count Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation(
        (data: Partial<Content>) => data,
      );
      mockContentRepo.save.mockImplementation((data: Partial<Content>) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(778, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          voteCount: 0,
        }),
      );
    });
  });

  describe('searchContents - 추가 케이스', () => {
    it('person 타입으로 검색하면 searchByType에 person을 전달해야 한다', async () => {
      const searchResult = {
        page: 1,
        total_pages: 1,
        total_results: 2,
        results: [{ id: 1 }],
      };
      mockTmdbService.searchByType.mockResolvedValue(searchResult);

      const result = await discoveryService.searchContents('배우', 'person', 1);

      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        '배우',
        'person',
        1,
      );
      expect(result).toEqual(searchResult);
    });

    it('tv 타입으로 검색하면 searchByType에 tv를 전달해야 한다', async () => {
      const searchResult = {
        page: 2,
        total_pages: 5,
        total_results: 50,
        results: [],
      };
      mockTmdbService.searchByType.mockResolvedValue(searchResult);

      const result = await discoveryService.searchContents('드라마', 'tv', 2);

      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        '드라마',
        'tv',
        2,
      );
      expect(result.page).toBe(2);
    });

    it('전체 검색 시 person은 항상 page 1로 호출해야 한다', async () => {
      const personResult = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      const movieResult = {
        page: 3,
        total_pages: 3,
        total_results: 10,
        results: [],
      };
      const tvResult = {
        page: 3,
        total_pages: 2,
        total_results: 5,
        results: [],
      };

      mockTmdbService.searchByType
        .mockResolvedValueOnce(personResult)
        .mockResolvedValueOnce(movieResult)
        .mockResolvedValueOnce(tvResult);

      await discoveryService.searchContents('test', undefined, 3);

      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'person',
        1,
      );
      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'movie',
        3,
      );
      expect(mockTmdbService.searchByType).toHaveBeenCalledWith(
        'test',
        'tv',
        3,
      );
    });
  });

  describe('getContentDetail - 추가 케이스', () => {
    it('TMDB에서 KR 이외의 지역 결과만 있으면 watchProviders가 null이어야 한다', async () => {
      mockContentRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const tmdbData = {
        id: 700,
        title: 'Non-KR Movie',
        original_title: 'Non-KR Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': {
          results: {
            US: { flatrate: [{ provider_id: 8, provider_name: 'Netflix' }] },
          },
        },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      const savedContent = {
        id: 20,
        tmdbId: 700,
        contentType: 'movie',
        title: 'Non-KR Movie',
      };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockImplementation((c: any) => Promise.resolve(c));

      const result = await catalogService.getContentDetail(700, 'movie');

      expect(result.watchProviders).toBeNull();
    });

    it('credits.cast가 20개 초과이면 20개로 잘라야 한다', async () => {
      mockContentRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const cast = Array.from({ length: 30 }, (_, i) => ({
        id: i + 1,
        name: `Actor ${i + 1}`,
        character: `Role ${i + 1}`,
        profile_path: null,
        order: i,
      }));

      const tmdbData = {
        id: 800,
        title: 'Big Cast Movie',
        original_title: 'Big Cast Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      const savedContent = {
        id: 21,
        tmdbId: 800,
        contentType: 'movie',
        title: 'Big Cast Movie',
      };
      mockContentRepo.create.mockReturnValue(savedContent);
      mockContentRepo.save.mockImplementation((c: any) => Promise.resolve(c));

      const result = await catalogService.getContentDetail(800, 'movie');

      expect(result.credits).toHaveLength(20);
    });
  });

  describe('mapTmdbToContent - adult 매핑', () => {
    it('TMDB adult가 true이면 adult: true로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 900,
        title: 'Adult Movie',
        original_title: 'Adult Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        adult: true,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation(
        (data: Partial<Content>) => data,
      );
      mockContentRepo.save.mockImplementation((data: Partial<Content>) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(900, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          adult: true,
        }),
      );
    });

    it('TMDB adult가 false이면 adult: false로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 901,
        title: 'Normal Movie',
        original_title: 'Normal Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        adult: false,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation(
        (data: Partial<Content>) => data,
      );
      mockContentRepo.save.mockImplementation((data: Partial<Content>) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(901, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          adult: false,
        }),
      );
    });

    it('TMDB adult가 없으면 기본값 false로 매핑해야 한다', async () => {
      mockContentRepo.findOne.mockResolvedValue(null);

      const tmdbData = {
        id: 902,
        title: 'No Adult Field Movie',
        original_title: 'No Adult Field Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.create.mockImplementation(
        (data: Partial<Content>) => data,
      );
      mockContentRepo.save.mockImplementation((data: Partial<Content>) =>
        Promise.resolve(data),
      );

      await catalogService.findOrFetchByTmdbId(902, 'movie');

      expect(mockContentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          adult: false,
        }),
      );
    });
  });

  describe('upsertFromTmdb - adult 보존', () => {
    it('기존 콘텐츠가 adult=true일 때 TMDB 갱신 후에도 adult=true가 유지되어야 한다', async () => {
      const existingContent = {
        id: 10,
        tmdbId: 999,
        contentType: 'movie',
        title: 'Blocked Movie',
        adult: true,
      };

      const tmdbData = {
        id: 999,
        title: 'Blocked Movie Updated',
        original_title: 'Blocked Movie Updated',
        poster_path: '/new.jpg',
        backdrop_path: null,
        overview: 'Updated',
        release_date: '2024-01-01',
        vote_average: 6.0,
        adult: false,
        genres: [],
        runtime: 90,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      // getContentDetail → 캐시 미스 → fetchAndSave → upsertFromTmdb
      mockContentRepo.findOne
        .mockResolvedValueOnce(null) // getContentDetail 캐시 미스
        .mockResolvedValueOnce(existingContent); // upsertFromTmdb 내부 findOne
      mockContentRepo.save.mockImplementation((c: Partial<Content>) =>
        Promise.resolve(c as Content),
      );

      const result = await catalogService.getContentDetail(999, 'movie');

      // save 호출 시 adult가 true로 유지되어야 한다
      const savedContent = mockContentRepo.save.mock.calls[0][0];
      expect(savedContent.adult).toBe(true);
      expect(result.title).toBe('Blocked Movie Updated');
    });

    it('기존 콘텐츠가 adult=false일 때 TMDB adult=true이면 adult=true로 반영해야 한다', async () => {
      const existingContent = {
        id: 11,
        tmdbId: 998,
        contentType: 'movie',
        title: 'Normal Movie',
        adult: false,
      };

      const tmdbData = {
        id: 998,
        title: 'Normal Movie',
        original_title: 'Normal Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        adult: true,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      mockContentRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingContent);
      mockContentRepo.save.mockImplementation((c: Partial<Content>) =>
        Promise.resolve(c as Content),
      );

      await catalogService.getContentDetail(998, 'movie');

      const savedContent = mockContentRepo.save.mock.calls[0][0];
      expect(savedContent.adult).toBe(true);
    });
  });

  describe('getAdultContents', () => {
    it('adult=true인 콘텐츠를 페이징하여 반환해야 한다', async () => {
      const adultList = [
        {
          id: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: 'Adult Movie',
          posterUrl: '/poster.jpg',
        },
        {
          id: 2,
          tmdbId: 456,
          contentType: 'tv',
          title: 'Adult TV',
          posterUrl: null,
        },
      ];
      mockContentRepo.findAndCount.mockResolvedValue([adultList, 2]);

      const result = await adultService.getAdultContents(1, 20);

      expect(result.data).toEqual(adultList);
      expect(result.total).toBe(2);
      expect(result.page).toBe(1);
      expect(result.totalPages).toBe(1);
    });

    it('차단된 콘텐츠가 없으면 빈 배열을 반환해야 한다', async () => {
      mockContentRepo.findAndCount.mockResolvedValue([[], 0]);

      const result = await adultService.getAdultContents();

      expect(result.data).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  describe('toggleAdult', () => {
    it('DB에 콘텐츠가 존재하면 adult 값을 업데이트해야 한다', async () => {
      const existingContent = {
        id: 1,
        tmdbId: 123,
        contentType: 'movie',
        title: 'Test Movie',
        adult: false,
      };
      mockContentRepo.findOne.mockResolvedValue(existingContent);
      mockContentRepo.save.mockImplementation((c: Partial<Content>) =>
        Promise.resolve(c),
      );

      const result = await adultService.toggleAdult(123, 'movie', true);

      expect(mockContentRepo.findOne).toHaveBeenCalledWith({
        where: { tmdbId: 123, contentType: 'movie' },
      });
      expect(result.adult).toBe(true);
      expect(mockContentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ adult: true }),
      );
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/movie/123',
      ]);
    });

    it('DB에 콘텐츠가 없으면 TMDB에서 가져온 후 adult를 설정해야 한다', async () => {
      // toggleAdult 내부 findOne: null (콘텐츠 미존재)
      // findOrFetchByTmdbId 내부 findOne: null (DB 미존재)
      mockContentRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const tmdbData = {
        id: 456,
        title: 'New Movie',
        original_title: 'New Movie',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockTmdbService.getDetails.mockResolvedValue(tmdbData);

      const fetchedContent = {
        id: 2,
        tmdbId: 456,
        contentType: 'movie',
        title: 'New Movie',
        adult: false,
      };
      mockContentRepo.create.mockReturnValue(fetchedContent);
      mockContentRepo.save.mockImplementation((c: Partial<Content>) =>
        Promise.resolve(c),
      );

      const result = await adultService.toggleAdult(456, 'movie', true);

      expect(mockTmdbService.getDetails).toHaveBeenCalledWith(456, 'movie');
      expect(result.adult).toBe(true);
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/movie/456',
      ]);
    });

    it('차단 해제 시 adult를 false로 설정해야 한다', async () => {
      const existingContent = {
        id: 1,
        tmdbId: 789,
        contentType: 'tv',
        title: 'Adult TV Show',
        adult: true,
      };
      mockContentRepo.findOne.mockResolvedValue(existingContent);
      mockContentRepo.save.mockImplementation((c: Partial<Content>) =>
        Promise.resolve(c),
      );

      const result = await adultService.toggleAdult(789, 'tv', false);

      expect(result.adult).toBe(false);
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/tv/789',
      ]);
    });
  });

  describe('searchContents - 차단 필터링', () => {
    it('타입 지정 검색 시 차단된 콘텐츠를 결과에서 제외해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([
        { tmdbId: 2, contentType: 'movie' },
      ]);

      const searchResult = {
        page: 1,
        total_pages: 1,
        total_results: 3,
        results: [{ id: 1 }, { id: 2 }, { id: 3 }],
      };
      mockTmdbService.searchByType.mockResolvedValue(searchResult);

      const result = await discoveryService.searchContents('test', 'movie', 1);

      expect(result.results).toHaveLength(2);
      expect(result.results.map((r: { id: number }) => r.id)).toEqual([1, 3]);
    });

    it('전체 검색 시 같은 타입의 차단된 콘텐츠만 제외해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([
        { tmdbId: 5, contentType: 'tv' },
      ]);

      const personResult = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      const movieResult = {
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [{ id: 5 }],
      };
      const tvResult = {
        page: 1,
        total_pages: 1,
        total_results: 2,
        results: [{ id: 5 }, { id: 6 }],
      };

      mockTmdbService.searchByType
        .mockResolvedValueOnce(personResult)
        .mockResolvedValueOnce(movieResult)
        .mockResolvedValueOnce(tvResult);

      const result = await discoveryService.searchContents('test');

      // tv:5는 차단, movie:5는 유지 (contentType이 다르므로)
      const movieResults = result.results.filter(
        (r: { media_type?: string; id: number }) => r.media_type !== 'person',
      );
      // movie id:5 유지 + tv id:6 유지 = results에 id:5, id:6 포함
      const resultIds = result.results.map((r: { id: number }) => r.id);
      expect(resultIds).toContain(5); // movie:5는 차단 아님
      expect(resultIds).toContain(6); // tv:6도 차단 아님
      expect(result.results).toHaveLength(2); // movie 1개 + tv 1개 (tv:5 제외)
    });
  });

  describe('discoverContents - 차단 필터링', () => {
    it('차단된 콘텐츠를 탐색 결과에서 제외해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([
        { tmdbId: 10, contentType: 'movie' },
      ]);

      const discoverResult = {
        page: 1,
        total_pages: 1,
        total_results: 2,
        results: [{ id: 10 }, { id: 11 }],
      };
      mockTmdbService.discoverByFilters.mockResolvedValue(discoverResult);

      const result = await discoveryService.discoverContents('movie', {
        page: 1,
      });

      expect(result.results).toHaveLength(1);
      expect(result.results[0].id).toBe(11);
    });
  });

  describe('getSitemapContents', () => {
    it('성인 콘텐츠를 제외하고 대표 콘텐츠 기준으로 tmdbId, contentType, lastModified를 반환해야 한다', async () => {
      const mockRows = [
        {
          tmdbId: '123',
          contentType: 'movie',
          lastModified: new Date('2026-03-15'),
        },
        {
          tmdbId: '456',
          contentType: 'tv',
          lastModified: '2026-03-14T00:00:00.000Z',
        },
      ];
      mockQueryBuilder.getRawMany.mockResolvedValue(mockRows);

      const result = await indexingService.getSitemapContents();

      expect(mockQueryBuilder.where).toHaveBeenCalledWith(
        'c.adult IS NOT TRUE',
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        "NULLIF(BTRIM(c.title), '') IS NOT NULL",
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        "NULLIF(BTRIM(c.overview), '') IS NOT NULL",
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        "NULLIF(BTRIM(c.poster_url), '') IS NOT NULL",
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.release_date IS NOT NULL',
      );
      expect(mockQueryBuilder.addSelect).toHaveBeenCalledWith(
        'COALESCE(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'lastModified',
      );
      expect(mockQueryBuilder.orderBy).toHaveBeenCalledWith(
        'COUNT(DISTINCT rv.id)',
        'DESC',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
        'COUNT(DISTINCT rk.id)',
        'DESC',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
        'CASE WHEN c.watch_providers IS NOT NULL THEN 1 ELSE 0 END',
        'DESC',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
        'c.vote_count',
        'DESC',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
        'COALESCE(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'DESC',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith('c.id', 'DESC');
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(10000);
      expect(result).toHaveLength(2);
      expect(result[0]).toHaveProperty('tmdbId', 123);
      expect(result[0]).toHaveProperty('contentType', 'movie');
      expect(result[0].lastModified).toEqual(new Date('2026-03-15'));
      expect(result[1]).toHaveProperty('tmdbId', 456);
      expect(result[1]).toHaveProperty('contentType', 'tv');
      expect(result[1].lastModified).toEqual(
        new Date('2026-03-14T00:00:00.000Z'),
      );
    });

    it('상세와 sitemap이 리뷰·랭킹·OTT·투표를 포함한 동일한 품질 판정을 사용해야 한다', async () => {
      const expectQualityConditions = () => {
        expect(mockQueryBuilder.where).toHaveBeenCalledWith(
          'c.adult IS NOT TRUE',
        );
        expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
          "NULLIF(BTRIM(c.title), '') IS NOT NULL",
        );
        expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
          "NULLIF(BTRIM(c.overview), '') IS NOT NULL",
        );
        expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
          "NULLIF(BTRIM(c.poster_url), '') IS NOT NULL",
        );
        expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
          'c.release_date IS NOT NULL',
        );

        const signalCall = mockQueryBuilder.andWhere.mock.calls.find(
          ([condition]) => String(condition).includes('rv.id IS NOT NULL'),
        );
        expect(signalCall?.[0]).toEqual(
          expect.stringContaining('rk.id IS NOT NULL'),
        );
        expect(signalCall?.[0]).toEqual(
          expect.stringContaining('c.watch_providers IS NOT NULL'),
        );
        expect(signalCall?.[0]).toEqual(
          expect.stringContaining('c.vote_count >= :minVoteCount'),
        );
        expect(signalCall?.[1]).toEqual({ minVoteCount: 100 });
      };
      const cachedContent = {
        id: 30,
        tmdbId: 789,
        contentType: 'movie',
        title: 'Contract Movie',
        updatedAt: new Date(),
        watchProviders: null,
        credits: [],
      };
      mockContentRepo.findOne.mockResolvedValue(cachedContent);
      mockQueryBuilder.getRawOne.mockResolvedValue({ id: 30 });

      await catalogService.getContentDetail(789, 'movie');
      expectQualityConditions();

      mockQueryBuilder.where.mockClear();
      mockQueryBuilder.andWhere.mockClear();
      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      await indexingService.getSitemapContents();
      expectQualityConditions();
    });

    it('콘텐츠가 없으면 빈 배열을 반환해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([]);

      const result = await indexingService.getSitemapContents();

      expect(result).toEqual([]);
    });
  });

  describe('getGoogleSitemapContents', () => {
    it('filmott 신호 cohort는 리뷰 또는 랭킹 조건을 추가해야 한다', async () => {
      mockQueryBuilder.getRawMany.mockResolvedValue([
        {
          tmdbId: '123',
          contentType: 'movie',
          lastModified: '2026-09-03T00:00:00.000Z',
        },
      ]);

      const result =
        await indexingService.getGoogleSitemapContents('filmott-signal');

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        '(rv.id IS NOT NULL OR rk.id IS NOT NULL)',
      );
      expect(mockQueryBuilder.addSelect).toHaveBeenCalledWith(
        'GREATEST(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'lastModified',
      );
      expect(mockQueryBuilder.addOrderBy).toHaveBeenCalledWith(
        'GREATEST(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'DESC',
      );
      expect(result).toEqual([
        {
          tmdbId: 123,
          contentType: 'movie',
          lastModified: new Date('2026-09-03T00:00:00.000Z'),
        },
      ]);
    });

    it('provider-high cohort는 filmott 신호를 제외하고 투표 2000 이상을 요구해야 한다', async () => {
      await indexingService.getGoogleSitemapContents('provider-high');

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith('rv.id IS NULL');
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith('rk.id IS NULL');
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.watch_providers IS NOT NULL',
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.vote_count >= :googleProviderHighMinVoteCount',
        { googleProviderHighMinVoteCount: 2000 },
      );
    });

    it('provider-mid cohort는 투표 1000 이상 2000 미만 범위를 요구해야 한다', async () => {
      await indexingService.getGoogleSitemapContents('provider-mid');

      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.vote_count >= :googleProviderMidMinVoteCount',
        { googleProviderMidMinVoteCount: 1000 },
      );
      expect(mockQueryBuilder.andWhere).toHaveBeenCalledWith(
        'c.vote_count < :googleProviderHighMinVoteCount',
        { googleProviderHighMinVoteCount: 2000 },
      );
      expect(mockQueryBuilder.limit).toHaveBeenCalledWith(10000);
    });
  });

  describe('cleanupExpiredPersonCache', () => {
    it('만료된 인물 캐시 엔트리를 삭제해야 한다', async () => {
      // 캐시에 만료 엔트리를 채우기 위해 getPersonDetail 호출
      const personData = { id: 1, name: 'Actor 1' };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ detail: personData }),
      );
      await personService.getPersonDetail(1);

      // 캐시 엔트리의 expiresAt을 과거로 설정하기 위해 다시 호출
      const personData2 = { id: 2, name: 'Actor 2' };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ detail: personData2 }),
      );
      await personService.getPersonDetail(2);

      // 내부 캐시 접근: personDetailCache에 expiresAt을 강제로 과거로 변경
      const detailCache = (
        personService as unknown as {
          personDetailCache: Map<number, { data: unknown; expiresAt: number }>;
        }
      ).personDetailCache;
      const entry1 = detailCache.get(1);
      if (entry1) entry1.expiresAt = Date.now() - 1000; // 만료

      expect(detailCache.size).toBe(2);

      personService.cleanupExpiredPersonCache();

      // 만료된 엔트리(id=1)만 삭제, 미만료(id=2) 유지
      expect(detailCache.size).toBe(1);
      expect(detailCache.has(1)).toBe(false);
      expect(detailCache.has(2)).toBe(true);
    });

    it('만료된 credits 캐시 엔트리를 삭제해야 한다', async () => {
      const creditsData = { cast: [], crew: [] };

      // blockedIds 캐시용
      mockContentRepo.find.mockResolvedValue([]);

      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ credits: creditsData }),
      );
      await personService.getPersonCredits(10);
      await personService.getPersonCredits(20);

      const creditsCache = (
        personService as unknown as {
          personCreditsCache: Map<number, { data: unknown; expiresAt: number }>;
        }
      ).personCreditsCache;
      const entry10 = creditsCache.get(10);
      if (entry10) entry10.expiresAt = Date.now() - 1000; // 만료

      expect(creditsCache.size).toBe(2);

      personService.cleanupExpiredPersonCache();

      expect(creditsCache.size).toBe(1);
      expect(creditsCache.has(10)).toBe(false);
      expect(creditsCache.has(20)).toBe(true);
    });

    it('만료된 엔트리가 없으면 아무것도 삭제하지 않아야 한다', async () => {
      const personData = { id: 5, name: 'Actor 5' };
      mockTmdbService.getPerson.mockResolvedValue(
        tmdbPerson({ detail: personData }),
      );
      await personService.getPersonDetail(5);

      const detailCache = (
        personService as unknown as {
          personDetailCache: Map<number, { data: unknown; expiresAt: number }>;
        }
      ).personDetailCache;
      expect(detailCache.size).toBe(1);

      personService.cleanupExpiredPersonCache();

      expect(detailCache.size).toBe(1);
      expect(detailCache.has(5)).toBe(true);
    });
  });

  describe('blockPersonContents', () => {
    const blockQueryBuilder = {
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn(),
    };

    it('cast와 crew 중복을 제거하고 정상 차단해야 한다', async () => {
      const creditsData = {
        cast: [
          { id: 100, media_type: 'movie', title: 'Movie A' },
          { id: 200, media_type: 'tv', name: 'TV B' },
        ],
        crew: [
          { id: 100, media_type: 'movie', title: 'Movie A', job: 'Director' },
          { id: 300, media_type: 'movie', title: 'Movie C', job: 'Producer' },
        ],
      };
      mockTmdbService.getPersonCredits.mockResolvedValue(creditsData);

      // 일괄 조회: DB에 movie:100, tv:200이 존재 (adult=false)
      const existingContents = [
        { id: 1, tmdbId: 100, contentType: 'movie', adult: false },
        { id: 2, tmdbId: 200, contentType: 'tv', adult: false },
      ];
      mockContentRepo.createQueryBuilder.mockReturnValue(blockQueryBuilder);
      blockQueryBuilder.getMany.mockResolvedValue(existingContents);

      // movie:300은 DB에 없으므로 fetch
      mockContentRepo.findOne.mockResolvedValueOnce(null);
      const fetchedContent = {
        id: 3,
        tmdbId: 300,
        contentType: 'movie',
        adult: false,
      };
      mockTmdbService.getDetails.mockResolvedValue({
        id: 300,
        title: 'Movie C',
        original_title: 'Movie C',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      });
      mockContentRepo.create.mockReturnValue(fetchedContent);
      mockContentRepo.save.mockResolvedValue(fetchedContent);
      mockContentRepo.update.mockResolvedValue({ affected: 3 });
      mockContentRepo.find.mockResolvedValue([
        { tmdbId: 100, contentType: 'movie' },
        { tmdbId: 200, contentType: 'tv' },
        { tmdbId: 300, contentType: 'movie' },
      ]);

      const result = await adultService.blockPersonContents(12345);

      // 중복 제거: movie:100, tv:200, movie:300 = 3개
      expect(result.total).toBe(3);
      expect(result.blocked).toBe(3);
      expect(result.failed).toBe(0);
      expect(mockContentRepo.update).toHaveBeenCalled();
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/movie/100',
        '/contents/tv/200',
        '/contents/movie/300',
      ]);
    });

    it('이미 adult=true인 항목을 건너뛰어야 한다', async () => {
      const creditsData = {
        cast: [
          { id: 100, media_type: 'movie', title: 'Already Blocked' },
          { id: 200, media_type: 'movie', title: 'Not Blocked' },
        ],
        crew: [],
      };
      mockTmdbService.getPersonCredits.mockResolvedValue(creditsData);

      const existingContents = [
        { id: 1, tmdbId: 100, contentType: 'movie', adult: true },
        { id: 2, tmdbId: 200, contentType: 'movie', adult: false },
      ];
      mockContentRepo.createQueryBuilder.mockReturnValue(blockQueryBuilder);
      blockQueryBuilder.getMany.mockResolvedValue(existingContents);
      mockContentRepo.update.mockResolvedValue({ affected: 1 });
      mockContentRepo.find.mockResolvedValue([
        { tmdbId: 200, contentType: 'movie' },
      ]);

      const result = await adultService.blockPersonContents(99999);

      // id:100은 이미 adult=true → 건너뜀, id:200만 차단
      expect(result.blocked).toBe(1);
      expect(result.total).toBe(2);
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/movie/200',
      ]);
    });

    it('TMDB fetch 실패 시 failed 카운트를 증가시키고 계속 진행해야 한다', async () => {
      const creditsData = {
        cast: [
          { id: 100, media_type: 'movie', title: 'Movie A' },
          { id: 200, media_type: 'movie', title: 'Fetch Fail Movie' },
        ],
        crew: [],
      };
      mockTmdbService.getPersonCredits.mockResolvedValue(creditsData);

      // 일괄 조회: DB에 아무것도 없음
      mockContentRepo.createQueryBuilder.mockReturnValue(blockQueryBuilder);
      blockQueryBuilder.getMany.mockResolvedValue([]);

      // movie:100 fetch 성공
      mockContentRepo.findOne.mockResolvedValueOnce(null);
      const fetchedContent = {
        id: 1,
        tmdbId: 100,
        contentType: 'movie',
        adult: false,
      };
      mockTmdbService.getDetails.mockResolvedValueOnce({
        id: 100,
        title: 'Movie A',
        original_title: 'Movie A',
        poster_path: null,
        backdrop_path: null,
        overview: null,
        release_date: null,
        vote_average: null,
        genres: [],
        runtime: null,
        credits: { cast: [] },
        'watch/providers': { results: {} },
      });
      mockContentRepo.create.mockReturnValueOnce(fetchedContent);
      mockContentRepo.save.mockResolvedValueOnce(fetchedContent);

      // movie:200 fetch 실패
      mockContentRepo.findOne.mockResolvedValueOnce(null);
      mockTmdbService.getDetails.mockRejectedValueOnce(
        new Error('TMDB API Error'),
      );

      mockContentRepo.update.mockResolvedValue({ affected: 1 });
      mockContentRepo.find.mockResolvedValue([
        { tmdbId: 100, contentType: 'movie' },
      ]);

      const result = await adultService.blockPersonContents(11111);

      expect(result.blocked).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.total).toBe(2);
      expect(mockRevalidateService.revalidatePaths).toHaveBeenCalledWith([
        '/',
        '/contents/movie/100',
      ]);
    });
  });
});
