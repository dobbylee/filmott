import { DataSource } from 'typeorm';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { MetricsRegistry } from '../monitoring/metrics-registry';
import { RecommendationCacheMetrics } from './recommendation-cache-metrics';
import {
  type RelatedContent,
  RelatedContentService,
} from './related-content.service';

describe('관련 작품 cache 크기 계측', () => {
  let registry: MetricsRegistry;
  let service: RelatedContentService;
  let load: jest.SpyInstance<
    Promise<RelatedContent[]>,
    [number, 'movie' | 'tv']
  >;

  const value = async (cache: string) => {
    const prefix = `filmott_cache_entries{cache="${cache}"} `;
    const line = (await registry.registry.metrics())
      .split('\n')
      .find((sample) => sample.startsWith(prefix));
    return line === undefined ? undefined : Number(line.slice(prefix.length));
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-24T00:00:00Z') });
    registry = new MetricsRegistry();
    service = new RelatedContentService({} as DataSource);
    new RecommendationCacheMetrics(new CacheMetrics(registry), service);
    load = jest.spyOn(
      service as unknown as {
        loadRelatedContents: (
          tmdbId: number,
          contentType: 'movie' | 'tv',
        ) => Promise<RelatedContent[]>;
      },
      'loadRelatedContents',
    );
  });
  afterEach(() => jest.useRealTimers());

  it('조회 중에는 중복 제거 Map에, 끝나면 cache에 세고 실패하면 둘 다 남기지 않아야 한다', async () => {
    let resolve: (value: RelatedContent[]) => void = () => undefined;
    load.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = service.findRelatedContents(1, 'movie');
    const second = service.findRelatedContents(1, 'movie');
    expect(await value('related_content_in_flight')).toBe(1);
    expect(await value('related_content')).toBe(0);

    resolve([]);
    await Promise.all([first, second]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await value('related_content_in_flight')).toBe(0);
    expect(await value('related_content')).toBe(1);

    load.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.findRelatedContents(2, 'tv')).rejects.toThrow();
    expect(await value('related_content_in_flight')).toBe(0);
    expect(await value('related_content')).toBe(1);
  });

  it('상한 eviction과 만료 키 재조회 삭제 뒤 cache 건수가 실제 보관 수와 같아야 한다', async () => {
    load.mockResolvedValue([]);
    for (let tmdbId = 1; tmdbId <= 501; tmdbId++) {
      await service.findRelatedContents(tmdbId, 'movie');
    }
    expect(await value('related_content')).toBe(500);

    // 만료만으로는 빠지지 않고, 같은 키를 다시 조회할 때 지운다.
    jest.advanceTimersByTime(60 * 60 * 1000);
    expect(await value('related_content')).toBe(500);
    load.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.findRelatedContents(501, 'movie')).rejects.toThrow();
    expect(await value('related_content')).toBe(499);
  });
});
