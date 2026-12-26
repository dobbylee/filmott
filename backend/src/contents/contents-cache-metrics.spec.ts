import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Content } from './content.entity';
import { ContentsCacheMetrics } from './contents-cache-metrics';
import { AdultContentService } from './services/adult-content.service';
import { ContentCatalogService } from './services/content-catalog.service';
import { ContentIndexingService } from './services/content-indexing.service';
import { PersonCatalogService } from './services/person-catalog.service';
import {
  TmdbNotFoundError,
  TmdbService,
} from '../integrations/tmdb/tmdb.service';
import { RevalidateService } from '../integrations/frontend-cache/revalidate.service';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { MetricsRegistry } from '../monitoring/metrics-registry';

const HOUR = 60 * 60 * 1000;

describe('contents cache 크기 계측', () => {
  const queryBuilder = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawMany: jest.fn(),
  };
  const contentRepo = {
    findOne: jest.fn(),
    save: jest.fn(),
    createQueryBuilder: jest.fn(() => queryBuilder),
  };
  const tmdb = {
    getDetails: jest.fn(),
    getPersonDetail: jest.fn(),
    getPersonCredits: jest.fn(),
  };
  let registry: MetricsRegistry;
  let person: PersonCatalogService;
  let catalog: ContentCatalogService;
  let adult: AdultContentService;

  const value = async (name: string, cache: string) => {
    const prefix = `${name}{cache="${cache}"} `;
    const line = (await registry.registry.metrics())
      .split('\n')
      .find((sample) => sample.startsWith(prefix));
    return line === undefined ? undefined : Number(line.slice(prefix.length));
  };
  const entries = (cache: string) => value('filmott_cache_entries', cache);
  const bytes = (cache: string) => value('filmott_cache_bytes', cache);
  const jsonBytes = (data: unknown) =>
    Buffer.byteLength(JSON.stringify(data), 'utf8');

  beforeEach(async () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T00:00:00Z') });
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        MetricsRegistry,
        CacheMetrics,
        ContentsCacheMetrics,
        PersonCatalogService,
        AdultContentService,
        ContentCatalogService,
        { provide: ContentIndexingService, useValue: {} },
        { provide: getRepositoryToken(Content), useValue: contentRepo },
        { provide: TmdbService, useValue: tmdb },
        {
          provide: RevalidateService,
          useValue: { revalidatePaths: jest.fn() },
        },
      ],
    }).compile();
    registry = module.get(MetricsRegistry);
    person = module.get(PersonCatalogService);
    catalog = module.get(ContentCatalogService);
    adult = module.get(AdultContentService);
  });
  afterEach(() => jest.useRealTimers());

  it('등록 직후 비어 있는 cache는 0으로 보여야 한다', async () => {
    for (const cache of [
      'person_detail',
      'person_credits',
      'content_missing_detail',
      'content_removed_detail',
      'adult_blocked_ids',
    ]) {
      expect(await entries(cache)).toBe(0);
    }
    expect(await bytes('person_detail')).toBe(0);
    expect(await bytes('person_credits')).toBe(0);
    expect(await bytes('content_missing_detail')).toBeUndefined();
  });

  it('인물 cache의 넣기·byte 예산 eviction·만료 정리 뒤 건수와 byte가 실제 보관 상태와 같아야 한다', async () => {
    // 상세 cache의 byte 예산은 8 MiB다. 3 MiB 항목 셋째에서 가장 오래된 항목이 빠진다.
    const detail = (id: number) => ({
      id,
      name: 'x'.repeat(3 * 1024 * 1024),
    });
    tmdb.getPersonDetail.mockImplementation((id: number) =>
      Promise.resolve(detail(id)),
    );
    await person.getPersonDetail(1);
    await person.getPersonDetail(2);
    expect(await entries('person_detail')).toBe(2);
    expect(await bytes('person_detail')).toBe(
      jsonBytes(detail(1)) + jsonBytes(detail(2)),
    );

    await person.getPersonDetail(3);
    expect(await entries('person_detail')).toBe(2);
    expect(await bytes('person_detail')).toBe(
      jsonBytes(detail(2)) + jsonBytes(detail(3)),
    );

    const credits = { cast: [], crew: [] };
    tmdb.getPersonCredits.mockResolvedValue(credits);
    queryBuilder.getRawMany.mockResolvedValue([]);
    await person.getPersonCredits(10);
    expect(await entries('person_credits')).toBe(1);
    expect(await bytes('person_credits')).toBe(jsonBytes(credits));

    // 만료만으로는 메모리에서 빠지지 않는다. 정리 cron이 지워야 줄어든다.
    jest.advanceTimersByTime(73 * HOUR);
    expect(await entries('person_detail')).toBe(2);
    person.cleanupExpiredPersonCache();
    expect(await entries('person_detail')).toBe(0);
    expect(await bytes('person_detail')).toBe(0);
    expect(await entries('person_credits')).toBe(0);
    expect(await bytes('person_credits')).toBe(0);
  });

  it('없는 작품 부정 cache는 만료 뒤에도 같은 키가 다시 조회되기 전까지 남아 있는 대로 세야 한다', async () => {
    contentRepo.findOne.mockResolvedValue(null);
    tmdb.getDetails.mockRejectedValue(new TmdbNotFoundError('/movie/1'));
    await expect(catalog.getContentDetail(1, 'movie')).rejects.toThrow();
    await expect(catalog.getContentDetail(2, 'tv')).rejects.toThrow();
    expect(await entries('content_missing_detail')).toBe(2);

    // 만료 안의 같은 키는 TMDB를 부르지 않고 그대로 1건이다.
    await expect(catalog.getContentDetail(1, 'movie')).rejects.toThrow();
    expect(await entries('content_missing_detail')).toBe(2);

    jest.advanceTimersByTime(HOUR);
    expect(await entries('content_missing_detail')).toBe(2);

    // 만료된 키를 다시 조회해 TMDB에서 찾으면 부정 cache에서 지운다.
    tmdb.getDetails.mockClear();
    const save = jest
      .spyOn(
        catalog as unknown as { fetchAndSave: () => Promise<unknown> },
        'fetchAndSave',
      )
      .mockResolvedValue({});
    await catalog.getContentDetail(1, 'movie');
    expect(save).toHaveBeenCalledTimes(1);
    expect(await entries('content_missing_detail')).toBe(1);
  });

  it('TMDB에서 삭제된 저장 작품은 부정 cache와 따로 세야 한다', async () => {
    contentRepo.findOne.mockResolvedValue({ id: 1, credits: [] });
    tmdb.getDetails.mockRejectedValue(new TmdbNotFoundError('/movie/1'));
    await expect(catalog.refetchByTmdbId(1, 'movie')).rejects.toThrow();

    expect(await entries('content_removed_detail')).toBe(1);
    expect(await entries('content_missing_detail')).toBe(0);
  });

  it('차단 ID cache는 조회한 ID 수를 세고 무효화 뒤 0이 되어야 한다', async () => {
    queryBuilder.getRawMany.mockResolvedValue([
      { tmdbId: 1, contentType: 'movie' },
      { tmdbId: 2, contentType: 'tv' },
      { tmdbId: 2, contentType: 'tv' },
    ]);
    await adult.getBlockedTmdbIds();
    expect(await entries('adult_blocked_ids')).toBe(2);

    // TTL이 지나도 다음 조회 전까지는 메모리에 남아 있다.
    jest.advanceTimersByTime(HOUR);
    expect(await entries('adult_blocked_ids')).toBe(2);

    contentRepo.findOne.mockResolvedValue({ tmdbId: 1, adult: false });
    contentRepo.save.mockImplementation((content: unknown) =>
      Promise.resolve(content),
    );
    await adult.toggleAdult(1, 'movie', false);
    expect(await entries('adult_blocked_ids')).toBe(0);
  });
});
