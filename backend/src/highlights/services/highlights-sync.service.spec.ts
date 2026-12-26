import { Logger } from '@nestjs/common';
import type { ContentCatalogService } from '../../contents/services/content-catalog.service';
import type { RevalidateService } from '../../integrations/frontend-cache/revalidate.service';
import type { StreamingAvailabilityService } from '../../integrations/streaming-availability/streaming-availability.service';
import type { TmdbService } from '../../integrations/tmdb/tmdb.service';
import { ContentMetadataService } from '../../recommendation/content-metadata.service';
import { HighlightsSyncService } from './highlights-sync.service';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

const none = null as never;

describe('OTT 인기작 수집 뒤 추천 metadata 준비', () => {
  const getTopShows = jest.fn();
  const getUpcoming = jest.fn();
  const query = jest.fn();
  /** 국내 제공 정보가 아직 없는 작품의 tmdbId */
  const withoutProviders = new Set<number>();
  let warn: jest.SpyInstance;

  /** metadata 서비스는 실제 구현을 쓰고 DB 조회(query)만 대체한다. */
  const setup = () => {
    const metadata = new ContentMetadataService(none, none, none, none, {
      query,
    } as never);
    const cacheOne = jest
      .spyOn(metadata, 'cacheContentMetadata')
      .mockResolvedValue(null);
    const manager = { query: jest.fn(), delete: jest.fn(), insert: jest.fn() };
    const service = new HighlightsSyncService(
      {
        manager: {
          transaction: (work: (value: typeof manager) => Promise<void>) =>
            work(manager),
        },
      } as never,
      {
        isConfigured: () => true,
        getTopShows,
        getUpcoming,
      } as unknown as StreamingAvailabilityService,
      {
        // DB id를 tmdbId와 다르게 해 넘기는 id를 구분한다.
        findOrFetchByTmdbId: (tmdbId: number) =>
          Promise.resolve({
            id: tmdbId + 1000,
            posterUrl: '/p.jpg',
            overview: '줄거리',
            releaseDate: new Date(),
            updatedAt: new Date(),
            adult: false,
            watchProviders: withoutProviders.has(tmdbId)
              ? null
              : { flatrate: [{ provider_id: 8 }] },
          }),
      } as unknown as ContentCatalogService,
      none as TmdbService,
      { revalidatePath: jest.fn() } as unknown as RevalidateService,
      metadata,
    );
    return { service, cacheOne };
  };
  const show = (tmdbId: number) => ({ tmdbId, type: 'movie', year: null });
  const upcoming = (tmdbId: number) => ({
    ...show(tmdbId),
    serviceId: 'netflix',
    season: null,
    timestamp: Date.now() / 1000 + 86400,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

  beforeEach(() => {
    withoutProviders.clear();
    getTopShows.mockReset().mockResolvedValue([]);
    getUpcoming.mockReset().mockResolvedValue([]);
    query.mockReset().mockResolvedValue([]);
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('저장한 인기작만 겹치지 않게 넘기고, 공개 예정작과 이미 있는 metadata는 건너뛰어야 한다', async () => {
    getTopShows.mockImplementation((apiId: string, type: string) => {
      if (type !== 'movie') return Promise.resolve([]);
      if (apiId === 'netflix') return Promise.resolve([show(1), show(2)]);
      if (apiId === 'disney') return Promise.resolve([show(2), show(3)]);
      return Promise.reject(new Error('api down'));
    });
    getUpcoming.mockImplementation((kind: string) =>
      Promise.resolve(kind === 'show' ? [upcoming(9)] : []),
    );
    query.mockResolvedValue([{ content_id: 1001 }]);
    const { service, cacheOne } = setup();

    await expect(service.refresh()).resolves.toEqual({
      saved: 5,
      failedLists: [
        'popular:amazon_prime:movie',
        'popular:apple_tv_plus:movie',
      ],
    });
    await settle();

    expect(query.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      [[1001, 1002, 1003]],
    ]);
    expect(cacheOne.mock.calls.map(([id]) => id)).toEqual([1002, 1003]);
  });

  it('국내 제공 정보가 아직 없는 신작은 목록에만 넣고 metadata는 만들지 않아야 한다', async () => {
    withoutProviders.add(1);
    getTopShows.mockResolvedValueOnce([show(1), show(2)]);
    const { service, cacheOne } = setup();

    await expect(service.refresh()).resolves.toMatchObject({ saved: 2 });
    await settle();

    expect(cacheOne.mock.calls.map(([id]) => id)).toEqual([1002]);
  });

  it('metadata 준비를 기다리지 않고, 실패해도 수집은 성공이어야 한다', async () => {
    getTopShows.mockResolvedValueOnce([show(1)]);
    let fail: (error: Error) => void = () => undefined;
    query.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const { service } = setup();

    await expect(service.refresh()).resolves.toEqual({
      saved: 1,
      failedLists: [],
    });
    expect(query).toHaveBeenCalledTimes(1);
    fail(new Error('db down'));
    await settle();

    expect(warn).toHaveBeenCalledWith('Metadata 배치 캐싱 실패: db down');
  });

  it('공개 예정작만 저장했거나 수집이 실패하면 metadata를 만들지 않아야 한다', async () => {
    getUpcoming.mockImplementation((kind: string) =>
      Promise.resolve(kind === 'show' ? [upcoming(9)] : []),
    );
    const { service } = setup();
    await expect(service.refresh()).resolves.toMatchObject({ saved: 1 });

    getUpcoming.mockResolvedValue([]);
    await expect(service.refresh()).rejects.toThrow(
      'OTT 인기작 수집에 실패했습니다.',
    );
    await settle();
    expect(query).not.toHaveBeenCalled();
  });
});
