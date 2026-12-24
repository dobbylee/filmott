import { Logger } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import { BackgroundTaskMetrics } from './background-task-metrics';
import { MetricsRegistry } from './metrics-registry';
import { ContentCatalogService } from '../contents/services/content-catalog.service';
import { PersonCatalogService } from '../contents/services/person-catalog.service';
import { RecommendationCandidateService } from '../recommendation/recommendation-candidate.service';
import type { ContentMetadataService } from '../recommendation/content-metadata.service';
import type { SimilarContent } from '../recommendation/recommendation.types';
import { RankingsSyncService } from '../rankings/services/rankings-sync.service';
import { RankingsSchedulerService } from '../rankings/services/rankings-scheduler.service';
import type { Ranking } from '../rankings/ranking.entity';
import { AuthService } from '../auth/auth.service';
import type { RefreshToken } from '../auth/entities/refresh-token.entity';

type Values = Record<string, number | undefined>;
const none = null as never;

const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

// catch·background 안에서 assertion하면 삼켜질 수 있으므로 값을 기록해 본문에서 검사한다.
describe('background 작업 소유자의 실행 수와 종료 상태', () => {
  let registry: MetricsRegistry;
  let metrics: BackgroundTaskMetrics;
  const values = async (): Promise<Values> =>
    Object.fromEntries(
      (await registry.registry.metrics())
        .split('\n')
        .filter((line) => line.startsWith('filmott_background_'))
        .map((line) => {
          const index = line.lastIndexOf(' ');
          return [line.slice(0, index), Number(line.slice(index + 1))];
        }),
    );
  const running = (all: Values, task: string) =>
    all[`filmott_background_tasks_running{task="${task}"}`];
  const runs = (all: Values, task: string, outcome: string) =>
    all[
      `filmott_background_task_runs_total{task="${task}",outcome="${outcome}"}`
    ];

  beforeEach(() => {
    registry = new MetricsRegistry();
    metrics = new BackgroundTaskMetrics(registry);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('작품 상세 백그라운드 갱신', () => {
    const setup = () => {
      const contentRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 1,
          tmdbId: 10,
          contentType: 'movie',
          credits: [],
          watchProviders: null,
          updatedAt: new Date(0),
        }),
      };
      const service = new ContentCatalogService(
        contentRepo as never,
        none,
        {
          isContentSearchIndexable: jest.fn().mockResolvedValue(true),
        } as never,
        metrics,
      );
      const fetchAndSave = jest.spyOn(
        service as unknown as { fetchAndSave: () => Promise<unknown> },
        'fetchAndSave',
      );
      return { service, fetchAndSave };
    };

    it('갱신 중에는 실행 중으로 세고 같은 작품 중복 요청은 건너뜀으로 센 뒤 성공하면 0이어야 한다', async () => {
      const { service, fetchAndSave } = setup();
      const refresh = deferred<unknown>();
      fetchAndSave.mockReturnValueOnce(refresh.promise);

      await service.getContentDetail(10, 'movie');
      await service.getContentDetail(10, 'movie');
      const during = await values();
      refresh.resolve({});
      await flush();

      expect(fetchAndSave).toHaveBeenCalledTimes(1);
      expect(running(during, 'content_detail_refresh')).toBe(1);
      expect(runs(during, 'content_detail_refresh', 'skipped')).toBe(1);
      const after = await values();
      expect(running(after, 'content_detail_refresh')).toBe(0);
      expect(runs(after, 'content_detail_refresh', 'succeeded')).toBe(1);
      expect(runs(after, 'content_detail_refresh', 'failed')).toBe(0);
    });

    it('갱신이 실패해도 실행 중 수를 줄이고 실패로 세며 다음 갱신을 막지 않아야 한다', async () => {
      const { service, fetchAndSave } = setup();
      fetchAndSave.mockRejectedValueOnce(new Error('tmdb down'));
      await service.getContentDetail(10, 'movie');
      await flush();
      fetchAndSave.mockResolvedValueOnce({});
      await service.getContentDetail(10, 'movie');
      await flush();

      const after = await values();
      expect(fetchAndSave).toHaveBeenCalledTimes(2);
      expect(running(after, 'content_detail_refresh')).toBe(0);
      expect(runs(after, 'content_detail_refresh', 'failed')).toBe(1);
      expect(runs(after, 'content_detail_refresh', 'succeeded')).toBe(1);
    });
  });

  describe('metadata 배치 캐싱 fire-and-forget', () => {
    const candidate = { contentId: 3 } as SimilarContent;

    it('채팅 추천 뒤 캐싱은 기다리지 않고 실행 중으로 셌다가 성공·실패 뒤 0이어야 한다', async () => {
      const batch = deferred<{
        cached: number;
        skipped: number;
        failed: number;
      }>();
      const metadata = {
        batchCacheByContentIds: jest
          .fn()
          .mockReturnValueOnce(batch.promise)
          .mockRejectedValueOnce(new Error('db down')),
      };
      const service = new RecommendationCandidateService(
        metadata as unknown as ContentMetadataService,
        none,
        none,
        none,
        metrics,
      );

      expect(
        service.cacheRecommendationMetadataInBackground([candidate]),
      ).toBeUndefined();
      const during = await values();
      batch.resolve({ cached: 1, skipped: 0, failed: 0 });
      service.cacheRecommendationMetadataInBackground([candidate]);
      await flush();

      expect(running(during, 'recommendation_metadata')).toBe(1);
      const after = await values();
      expect(running(after, 'recommendation_metadata')).toBe(0);
      expect(runs(after, 'recommendation_metadata', 'succeeded')).toBe(1);
      expect(runs(after, 'recommendation_metadata', 'failed')).toBe(1);
      // 실패는 기존처럼 경고로 남는다.
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        expect.stringContaining('추천 후보 metadata 캐싱 실패'),
      );
    });

    it('랭킹 수집 뒤 캐싱도 성공·실패 뒤 실행 중 수가 0이어야 한다', async () => {
      const batch = deferred<{
        cached: number;
        skipped: number;
        failed: number;
      }>();
      const metadata = {
        batchCacheByContentIds: jest
          .fn()
          .mockReturnValueOnce(batch.promise)
          .mockRejectedValueOnce(new Error('db down')),
      };
      const service = new RankingsSyncService(
        none,
        none,
        none,
        none,
        metadata as unknown as ContentMetadataService,
        none,
        metrics,
      );
      const start = (ids: number[]) =>
        (
          service as unknown as {
            cacheMetadataInBackground: (contentIds: number[]) => void;
          }
        ).cacheMetadataInBackground(ids);

      start([1]);
      const during = await values();
      batch.resolve({ cached: 1, skipped: 0, failed: 0 });
      start([2]);
      await flush();

      expect(running(during, 'ranking_metadata')).toBe(1);
      const after = await values();
      expect(running(after, 'ranking_metadata')).toBe(0);
      expect(runs(after, 'ranking_metadata', 'succeeded')).toBe(1);
      expect(runs(after, 'ranking_metadata', 'failed')).toBe(1);
    });
  });

  describe('랭킹 cron', () => {
    const ranking = { rank: 1 } as Ranking;
    const setup = (count: number | Error) => {
      const rankingRepo = {
        count:
          count instanceof Error
            ? jest.fn().mockRejectedValue(count)
            : jest.fn().mockResolvedValue(count),
      };
      const sync = {
        fetchDailyBoxOffice: jest.fn().mockResolvedValue([ranking]),
        fetchWeeklyBoxOffice: jest.fn().mockResolvedValue([ranking]),
        fetchAllTrending: jest.fn().mockResolvedValue(undefined),
        fetchKoreanTvDiscover: jest.fn().mockResolvedValue(undefined),
      };
      const scheduler = new RankingsSchedulerService(
        rankingRepo as unknown as Repository<Ranking>,
        sync as unknown as RankingsSyncService,
        metrics,
      );
      return { scheduler, sync };
    };

    // 실제 sync 서비스의 오류 처리 정책(삼키고 빈 배열·void 반환)을 그대로 통과시킨다.
    const setupWithRealSync = (kobis: {
      getDailyBoxOffice?: jest.Mock;
      getWeeklyBoxOffice?: jest.Mock;
    }) => {
      const rankingRepo = {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((value: unknown) => value),
        upsert: jest.fn().mockResolvedValue(undefined),
      };
      const tmdb = {
        searchByType: jest.fn().mockResolvedValue({ results: [] }),
        getTrending: jest.fn().mockRejectedValue(new Error('tmdb down')),
        discoverByFilters: jest.fn().mockRejectedValue(new Error('tmdb down')),
      };
      const revalidate = {
        revalidatePath: jest.fn().mockResolvedValue(undefined),
      };
      const sync = new RankingsSyncService(
        rankingRepo as unknown as Repository<Ranking>,
        kobis as never,
        tmdb as never,
        none,
        none,
        revalidate as never,
        metrics,
      );
      const scheduler = new RankingsSchedulerService(
        rankingRepo as unknown as Repository<Ranking>,
        sync,
        metrics,
      );
      return { scheduler, rankingRepo };
    };

    it('재시도 cron이 이미 충분한 랭킹을 확인하면 건너뜀, 재수집해 저장하면 성공으로 세야 한다', async () => {
      const full = setup(10);
      await expect(
        full.scheduler.retryDailyBoxOfficeIfMissing(),
      ).resolves.toBeUndefined();
      await full.scheduler.retryWeeklyBoxOfficeIfMissing();
      const missing = setup(3);
      await missing.scheduler.retryDailyBoxOfficeIfMissing();
      await missing.scheduler.scheduleDailyBoxOfficeMidnight();

      const after = await values();
      expect(full.sync.fetchDailyBoxOffice).not.toHaveBeenCalled();
      expect(missing.sync.fetchDailyBoxOffice).toHaveBeenCalledTimes(2);
      expect(runs(after, 'ranking_daily_box_office', 'skipped')).toBe(1);
      expect(runs(after, 'ranking_daily_box_office', 'succeeded')).toBe(2);
      expect(runs(after, 'ranking_weekly_box_office', 'skipped')).toBe(1);
      expect(running(after, 'ranking_daily_box_office')).toBe(0);
      expect(running(after, 'ranking_weekly_box_office')).toBe(0);
    });

    it('sync 서비스가 삼킨 KOBIS 수집 실패는 성공이 아닌 empty로 세고 빈 배열 반환은 그대로여야 한다', async () => {
      const kobisError = new Error('kobis down');
      const { scheduler } = setupWithRealSync({
        getDailyBoxOffice: jest.fn().mockRejectedValue(kobisError),
        getWeeklyBoxOffice: jest.fn().mockRejectedValue(kobisError),
      });

      await expect(scheduler.scheduleDailyBoxOfficeMidnight()).resolves.toEqual(
        [],
      );
      await expect(scheduler.scheduleDailyBoxOfficeNoon()).resolves.toEqual([]);
      await expect(scheduler.scheduleWeeklyBoxOffice()).resolves.toEqual([]);
      await expect(scheduler.retryWeeklyBoxOfficeIfMissing()).resolves.toEqual(
        [],
      );

      const after = await values();
      expect(runs(after, 'ranking_daily_box_office', 'empty')).toBe(2);
      expect(runs(after, 'ranking_daily_box_office', 'succeeded')).toBe(0);
      expect(runs(after, 'ranking_weekly_box_office', 'empty')).toBe(2);
      expect(runs(after, 'ranking_weekly_box_office', 'succeeded')).toBe(0);
      expect(running(after, 'ranking_daily_box_office')).toBe(0);
      expect(running(after, 'ranking_weekly_box_office')).toBe(0);
    });

    it('KOBIS가 아직 집계를 내지 않아 목록이 비어도 실패가 아닌 empty로 세야 한다', async () => {
      // 정상 응답의 빈 목록은 sync 서비스가 그대로 빈 배열로 돌려준다. 수집 실패와 구분할 수 없다.
      const { scheduler, rankingRepo } = setupWithRealSync({
        getDailyBoxOffice: jest.fn().mockResolvedValue([]),
      });
      await expect(scheduler.scheduleDailyBoxOfficeMidnight()).resolves.toEqual(
        [],
      );
      const after = await values();
      expect(rankingRepo.upsert).toHaveBeenCalledWith([], expect.any(Array));
      expect(runs(after, 'ranking_daily_box_office', 'empty')).toBe(1);
      expect(runs(after, 'ranking_daily_box_office', 'failed')).toBe(0);
    });

    it('재시도 cron의 랭킹 수 확인이 실패하면 daily·weekly 모두 failed로 세고 기존 반환·예외는 그대로여야 한다', async () => {
      const { scheduler, sync } = setup(new Error('db'));
      await expect(scheduler.retryDailyBoxOfficeIfMissing()).rejects.toThrow(
        'db',
      );
      await expect(scheduler.retryWeeklyBoxOfficeIfMissing()).resolves.toEqual(
        [],
      );

      const after = await values();
      expect(sync.fetchDailyBoxOffice).not.toHaveBeenCalled();
      expect(sync.fetchWeeklyBoxOffice).not.toHaveBeenCalled();
      expect(runs(after, 'ranking_daily_box_office', 'failed')).toBe(1);
      expect(runs(after, 'ranking_weekly_box_office', 'failed')).toBe(1);
      expect(runs(after, 'ranking_weekly_box_office', 'empty')).toBe(0);
      expect(running(after, 'ranking_daily_box_office')).toBe(0);
      expect(running(after, 'ranking_weekly_box_office')).toBe(0);
    });

    it('현재 한계: trending·한국 TV는 TMDB 실패를 안에서 삼켜 succeeded로 남는다', async () => {
      const { scheduler } = setupWithRealSync({});
      await expect(scheduler.fetchAllTrending()).resolves.toBeUndefined();
      await expect(scheduler.fetchKoreanTvDiscover()).resolves.toBeUndefined();

      const after = await values();
      expect(runs(after, 'ranking_trending', 'succeeded')).toBe(1);
      expect(runs(after, 'ranking_trending', 'failed')).toBe(0);
      expect(runs(after, 'ranking_korean_tv', 'succeeded')).toBe(1);
      expect(runs(after, 'ranking_korean_tv', 'failed')).toBe(0);
      expect(running(after, 'ranking_trending')).toBe(0);
      expect(running(after, 'ranking_korean_tv')).toBe(0);
    });

    it('cron 밖으로 던져진 예외는 failed로 세고 실행 중에는 1이었다가 0이어야 한다', async () => {
      const { scheduler, sync } = setup(0);
      const error = new Error('revalidate down');
      sync.fetchAllTrending.mockRejectedValueOnce(error);
      const korean = deferred<void>();
      sync.fetchKoreanTvDiscover.mockReturnValueOnce(korean.promise);

      await expect(scheduler.fetchAllTrending()).rejects.toBe(error);
      const discover = scheduler.fetchKoreanTvDiscover();
      const during = await values();
      korean.resolve();
      await discover;

      expect(running(during, 'ranking_korean_tv')).toBe(1);
      const after = await values();
      expect(runs(after, 'ranking_trending', 'failed')).toBe(1);
      expect(running(after, 'ranking_trending')).toBe(0);
      expect(runs(after, 'ranking_korean_tv', 'succeeded')).toBe(1);
      expect(running(after, 'ranking_korean_tv')).toBe(0);
    });
  });

  describe('정리 cron', () => {
    it('인물 cache 정리는 실행 뒤 성공으로 세야 한다', async () => {
      const service = new PersonCatalogService(none, none, metrics);
      service.cleanupExpiredPersonCache();
      const after = await values();
      expect(runs(after, 'person_cache_cleanup', 'succeeded')).toBe(1);
      expect(running(after, 'person_cache_cleanup')).toBe(0);
    });

    it('refresh token 정리는 성공·실패 뒤 실행 중 수가 0이고 실패는 그대로 전달해야 한다', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affected: 1 })
        .mockRejectedValueOnce(new Error('db down'));
      const builder = {
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute,
      };
      const service = new AuthService(
        none,
        none,
        {
          createQueryBuilder: () => builder,
        } as unknown as Repository<RefreshToken>,
        none as DataSource,
        metrics,
      );

      await service.cleanExpiredTokens();
      await expect(service.cleanExpiredTokens()).rejects.toThrow('db down');

      const after = await values();
      expect(runs(after, 'refresh_token_cleanup', 'succeeded')).toBe(1);
      expect(runs(after, 'refresh_token_cleanup', 'failed')).toBe(1);
      expect(running(after, 'refresh_token_cleanup')).toBe(0);
    });
  });
});
