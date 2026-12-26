import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Gauge } from '@prometheus-io/client';
import { MetricsRegistry } from './metrics-registry';

/**
 * 프로세스 메모리에 오래 남는 자료구조의 고정된 이름. label 값은 이 목록만 쓴다.
 * person_detail·person_credits: 인물 상세·크레딧 LRU cache(건수·JSON byte 예산)
 * content_missing_detail: TMDB에 없는 작품 상세의 부정 cache(상한 없음, 같은 키 조회 때만 만료 삭제)
 * content_removed_detail: 저장돼 있지만 TMDB에서 삭제된 작품(1만 건까지, 오래된 것부터 뺀다)
 * adult_blocked_ids: 차단 작품 ID 집합 cache(만료 뒤 다음 조회까지 남는다)
 * related_content: 관련 작품 LRU cache, related_content_in_flight: 같은 작품 동시 조회 중복 제거
 * anonymous_chat_ip: 비로그인 채팅 하루 상한의 IP별 집계(날짜가 바뀐 뒤 첫 요청에서 비운다)
 * throttler: @nestjs/throttler 기본 메모리 저장소의 키 수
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
 * cache 크기를 scrape 시점에 읽어 내보낸다. 소유 모듈이 register로 읽는 함수를 넘긴다.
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
