import { Logger } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import { BackgroundTaskMetrics } from './background-task-metrics';
import { MetricsRegistry } from './metrics-registry';
import { ContentCatalogService } from '../contents/services/content-catalog.service';
import { PersonCatalogService } from '../contents/services/person-catalog.service';
import { RecommendationCandidateService } from '../recommendation/recommendation-candidate.service';
import { ContentMetadataService } from '../recommendation/content-metadata.service';
import { KoreanTvDiscoveryService } from '../recommendation/korean-tv-discovery.service';
import type { SimilarContent } from '../recommendation/recommendation.types';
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

    it('작품 수집 뒤 캐싱도 기다리지 않고 성공·실패 뒤 실행 중 수가 0이어야 한다', async () => {
      const service = new ContentMetadataService(
        none,
        none,
        none,
        none,
        none,
        metrics,
      );
      const batch = deferred<{
        cached: number;
        skipped: number;
        failed: number;
      }>();
      jest
        .spyOn(service, 'batchCacheByContentIds')
        .mockReturnValueOnce(batch.promise)
        .mockRejectedValueOnce(new Error('db down'));

      expect(service.cacheCollectedInBackground([1])).toBeUndefined();
      const during = await values();
      batch.resolve({ cached: 1, skipped: 0, failed: 0 });
      service.cacheCollectedInBackground([2]);
      // 넘길 작품이 없으면 실행으로 세지 않는다.
      service.cacheCollectedInBackground([]);
      await flush();

      expect(running(during, 'ranking_metadata')).toBe(1);
      const after = await values();
      expect(running(after, 'ranking_metadata')).toBe(0);
      expect(runs(after, 'ranking_metadata', 'succeeded')).toBe(1);
      expect(runs(after, 'ranking_metadata', 'failed')).toBe(1);
      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        'Metadata 배치 캐싱 실패: db down',
      );
    });
  });

  describe('한국 TV 수집 cron', () => {
    it('현재 한계: 실행 중에는 1로 세고, TMDB 실패는 안에서 삼켜 succeeded로 남는다', async () => {
      let fail: (error: Error) => void = () => undefined;
      const service = new KoreanTvDiscoveryService(
        {
          discoverByFilters: () =>
            new Promise((_resolve, reject) => {
              fail = reject;
            }),
        } as never,
        none,
        none,
        metrics,
      );

      const discover = service.fetchKoreanTvDiscover();
      const during = await values();
      fail(new Error('tmdb down'));
      await expect(discover).resolves.toBeUndefined();

      expect(running(during, 'ranking_korean_tv')).toBe(1);
      const after = await values();
      expect(running(after, 'ranking_korean_tv')).toBe(0);
      expect(runs(after, 'ranking_korean_tv', 'succeeded')).toBe(1);
      expect(runs(after, 'ranking_korean_tv', 'failed')).toBe(0);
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
