import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { BackgroundTaskMetrics } from '../../monitoring/background-task-metrics';
import { Cron } from '@nestjs/schedule';
import {
  TmdbNotFoundError,
  TmdbService,
  TmdbPerson,
  TmdbPersonDetail,
  TmdbPersonCredit,
  TmdbPersonCreditsResult,
} from '../../integrations/tmdb/tmdb.service';
import { ExternalApiUnavailableException } from '../../common/external-api-error.util';
import { AdultContentService } from './adult-content.service';
import { PersonCache } from './person-cache';
const PERSON_CACHE_TTL_MS = 72 * 60 * 60 * 1000;
const PERSON_CACHE_MAX_ENTRIES = 10_000;
const PERSON_DETAIL_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const PERSON_CREDITS_CACHE_MAX_BYTES = 32 * 1024 * 1024;
@Injectable()
export class PersonCatalogService {
  private readonly logger = new Logger(PersonCatalogService.name);
  constructor(
    private readonly tmdbService: TmdbService,
    private readonly adultService: AdultContentService,
    @Optional() private readonly backgroundTasks?: BackgroundTaskMetrics,
  ) {}

  private readonly personDetailCache = new PersonCache<TmdbPersonDetail>(
    PERSON_CACHE_MAX_ENTRIES,
    PERSON_DETAIL_CACHE_MAX_BYTES,
  );
  private readonly personCreditsCache =
    new PersonCache<TmdbPersonCreditsResult>(
      PERSON_CACHE_MAX_ENTRIES,
      PERSON_CREDITS_CACHE_MAX_BYTES,
    );
  /** 인물 화면은 상세와 출연작을 동시에 조회하므로 진행 중인 TMDB 요청을 함께 쓴다. */
  private readonly loadingPersons = new Map<number, Promise<TmdbPerson>>();

  /** 지표용. 만료됐지만 아직 정리되지 않은 항목도 메모리에 있으므로 함께 센다. */
  personCacheSizes(): Record<
    'detail' | 'credits',
    { entries: number; bytes: number }
  > {
    return {
      detail: {
        entries: this.personDetailCache.size,
        bytes: this.personDetailCache.bytes,
      },
      credits: {
        entries: this.personCreditsCache.size,
        bytes: this.personCreditsCache.bytes,
      },
    };
  }

  /**
   * 인물 상세 정보 (72시간 TTL 캐시)
   */
  async getPersonDetail(personId: number): Promise<TmdbPersonDetail> {
    const cached = this.personDetailCache.get(personId);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    try {
      return (await this.loadPerson(personId)).detail;
    } catch (error) {
      if (error instanceof TmdbNotFoundError) {
        throw new NotFoundException(`인물을 찾을 수 없습니다: ${personId}`);
      }

      if (cached && error instanceof ExternalApiUnavailableException) {
        this.logger.warn(
          `TMDB 인물 상세 일시적 요청 실패, stale cache 사용 (${personId})`,
        );
        return cached.data;
      }
      throw error;
    }
  }

  /**
   * 인물 필모그래피 (movie/tv만, 최신순 정렬, 72시간 TTL 캐시)
   */
  async getPersonCredits(personId: number): Promise<TmdbPersonCreditsResult> {
    let raw: TmdbPersonCreditsResult;
    const cached = this.personCreditsCache.get(personId);
    if (cached && Date.now() < cached.expiresAt) {
      raw = cached.data;
    } else {
      try {
        raw = (await this.loadPerson(personId)).credits;
      } catch (error) {
        if (error instanceof TmdbNotFoundError) {
          throw new NotFoundException(`인물을 찾을 수 없습니다: ${personId}`);
        }

        if (cached && error instanceof ExternalApiUnavailableException) {
          this.logger.warn(
            `TMDB 인물 크레딧 일시적 요청 실패, stale cache 사용 (${personId})`,
          );
          raw = cached.data;
        } else {
          throw error;
        }
      }
    }

    const blockedIds = await this.adultService.getBlockedTmdbIds();

    const filterAndSort = (items: TmdbPersonCredit[]) => {
      return items
        .filter(
          (item) =>
            (item.media_type === 'movie' || item.media_type === 'tv') &&
            !blockedIds.has(`${item.media_type}:${item.id}`),
        )
        .sort((a, b) => {
          const dateA = a.release_date || a.first_air_date || '';
          const dateB = b.release_date || b.first_air_date || '';
          if (!dateA && !dateB) return 0;
          if (!dateA) return 1;
          if (!dateB) return -1;
          return dateB.localeCompare(dateA);
        });
    };

    return {
      cast: filterAndSort(raw.cast),
      crew: filterAndSort(raw.crew),
    };
  }

  /** TMDB에서 상세와 출연작을 한 번에 받아 두 캐시에 넣는다. */
  private loadPerson(personId: number): Promise<TmdbPerson> {
    const loading = this.loadingPersons.get(personId);
    if (loading) return loading;

    const request = this.tmdbService
      .getPerson(personId)
      .then((person) => {
        const expiresAt = Date.now() + PERSON_CACHE_TTL_MS;
        this.personDetailCache.set(personId, {
          data: person.detail,
          expiresAt,
        });
        this.personCreditsCache.set(personId, {
          data: person.credits,
          expiresAt,
        });
        return person;
      })
      .finally(() => this.loadingPersons.delete(personId));
    this.loadingPersons.set(personId, request);
    return request;
  }

  @Cron('0 */6 * * *', { name: 'person-cache-cleanup', timeZone: 'Asia/Seoul' })
  cleanupExpiredPersonCache(): void {
    if (this.backgroundTasks) {
      this.backgroundTasks.trackSync('person_cache_cleanup', () =>
        this.removeExpiredPersonCache(),
      );
      return;
    }
    this.removeExpiredPersonCache();
  }

  private removeExpiredPersonCache(): void {
    const now = Date.now();
    let detailRemoved = 0;
    let creditsRemoved = 0;

    for (const [key, entry] of this.personDetailCache) {
      if (now >= entry.expiresAt) {
        this.personDetailCache.delete(key);
        detailRemoved++;
      }
    }
    for (const [key, entry] of this.personCreditsCache) {
      if (now >= entry.expiresAt) {
        this.personCreditsCache.delete(key);
        creditsRemoved++;
      }
    }

    if (detailRemoved > 0 || creditsRemoved > 0) {
      this.logger.log(
        `인물 캐시 정리: detail ${detailRemoved}건, credits ${creditsRemoved}건 제거 ` +
          `(남은: detail ${this.personDetailCache.size}, credits ${this.personCreditsCache.size})`,
      );
    }
  }
}
