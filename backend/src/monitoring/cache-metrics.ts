import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Gauge } from '@prometheus-io/client';
import { MetricsRegistry } from './metrics-registry';

/**
 * label 값은 이 목록만 쓴다. 크기 상한이 없는 cache를 더하면
 * ops/monitoring/render.mjs의 unboundedCaches에도 넣는다.
 */
export const CACHE_NAMES = [
  'person_detail',
  'person_credits',
  'content_missing_detail',
  'content_removed_detail',
  'adult_blocked_ids',
  'related_content',
  'related_content_in_flight',
  'anonymous_chat_ip',
  'throttler',
] as const;
export type CacheName = (typeof CACHE_NAMES)[number];

export interface CacheSizeSource {
  /** 지금 저장된 엔트리 수. scrape마다 실제 자료구조에서 읽는다(O(1)이어야 한다). */
  entries(): number;
  /** byte 예산이 있는 cache의 현재 byte 추정값. */
  bytes?(): number;
}

/**
 * 읽기가 실패하거나 값이 숫자가 아니면 그 series를 빼고 0으로 내지 않는다.
 * 계측 실패가 업무 동작이나 다른 지표를 깨뜨리지 않도록 예외는 삼키고 경고만 남긴다.
 */
@Injectable()
export class CacheMetrics {
  private readonly logger = new Logger(CacheMetrics.name);
  private readonly sources = new Map<CacheName, CacheSizeSource>();

  constructor(
    metricsRegistry: MetricsRegistry,
    @Optional()
    @Inject(ThrottlerStorage)
    throttlerStorage?: unknown,
  ) {
    const registers = [metricsRegistry.registry];
    const sources = this.sources;
    const read = (
      cache: CacheName,
      value: (source: CacheSizeSource) => number | undefined,
    ): number | null => {
      try {
        const source = sources.get(cache);
        const result = source ? value(source) : undefined;
        if (result === undefined) return null;
        if (!Number.isFinite(result) || result < 0) {
          this.logger.warn(`cache 지표 값이 올바르지 않음 (${cache})`);
          return null;
        }
        return result;
      } catch (error) {
        this.logger.warn(
          `cache 지표 읽기 실패 (${cache}): ${error instanceof Error ? error.name : 'unknown'}`,
        );
        return null;
      }
    };
    new Gauge({
      name: 'filmott_cache_entries',
      help: 'Entries currently held by each in-process cache.',
      labelNames: ['cache'],
      registers,
      collect() {
        this.reset();
        for (const cache of sources.keys()) {
          const entries = read(cache, (source) => source.entries());
          if (entries !== null) this.set({ cache }, entries);
        }
      },
    });
    new Gauge({
      name: 'filmott_cache_bytes',
      help: 'Estimated serialized bytes held by each byte-budgeted in-process cache.',
      labelNames: ['cache'],
      registers,
      collect() {
        this.reset();
        for (const cache of sources.keys()) {
          const bytes = read(cache, (source) => source.bytes?.());
          if (bytes !== null) this.set({ cache }, bytes);
        }
      },
    });

    // 기본 메모리 저장소만 공개 getter(storage)로 셀 수 있다. 다른 저장소는 세지 않는다.
    if (throttlerStorage instanceof ThrottlerStorageService) {
      this.register('throttler', {
        entries: () => throttlerStorage.storage.size,
      });
    }
  }

  register(cache: CacheName, source: CacheSizeSource): void {
    if (this.sources.has(cache)) {
      // 같은 이름을 두 곳에서 등록하면 처음 것을 유지한다. 앱 시작은 막지 않는다.
      this.logger.warn(`cache 지표 중복 등록 무시 (${cache})`);
      return;
    }
    this.sources.set(cache, source);
  }
}
