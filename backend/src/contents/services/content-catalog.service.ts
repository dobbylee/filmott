import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  BackgroundTaskMetrics,
  trackBackground,
} from '../../monitoring/background-task-metrics';

import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Content } from '../content.entity';
import {
  TmdbItem,
  TmdbNotFoundError,
  TmdbService,
} from '../../integrations/tmdb/tmdb.service';
import {
  TMDB_IMAGE_BASE,
  GENRE_NAME_MAP,
  CONTENT_DETAIL_READ_REFRESH_MS,
  CONTENT_DETAIL_TTL_MS,
} from '../../common/constants';
import { ContentIndexingService } from './content-indexing.service';

const NEGATIVE_DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const REMOVED_DETAIL_CACHE_LIMIT = 10_000;
const MAX_TMDB_ID = 20_000_000;

@Injectable()
export class ContentCatalogService {
  private readonly logger = new Logger(ContentCatalogService.name);
  constructor(
    @InjectRepository(Content)
    private readonly contentRepo: Repository<Content>,
    private readonly tmdbService: TmdbService,
    private readonly indexingService: ContentIndexingService,
    @Optional() private readonly backgroundTasks?: BackgroundTaskMetrics,
  ) {}

  private readonly refreshingIds = new Set<string>();
  private readonly missingDetailCache = new Map<string, number>();
  /**
   * 저장돼 있지만 TMDB에서 삭제된 작품과 다음 확인 시각. 저장된 정보는 계속 보여 준다.
   * updated_at은 제공 정보가 최신이라는 뜻으로도 쓰이므로(OTT 모음) 삭제된 작품에는 갱신하지 않는다.
   */
  private readonly removedDetailCache = new Map<string, number>();

  /** 지표용. 만료됐지만 같은 키로 다시 조회되지 않아 남은 항목도 센다. */
  missingDetailCacheSize(): number {
    return this.missingDetailCache.size;
  }

  /** 지표용. 만료됐지만 다시 조회되지 않아 남은 항목도 센다. */
  removedDetailCacheSize(): number {
    return this.removedDetailCache.size;
  }

  /**
   * DB에서 캐시 히트 시 반환, 미스 시 TMDB에서 fetch하여 저장 후 반환
   */
  async findOrFetchByTmdbId(
    tmdbId: number,
    type: 'movie' | 'tv',
    signal?: AbortSignal,
  ): Promise<Content> {
    const signalArgs: [] | [AbortSignal] = signal ? [signal] : [];
    const existing = await this.contentRepo.findOne({
      where: { tmdbId, contentType: type },
    });
    signal?.throwIfAborted();

    if (existing) {
      return existing;
    }

    const tmdbData = await this.tmdbService
      .getDetails(tmdbId, type, ...signalArgs)
      .catch((error: unknown) => {
        if (!(error instanceof TmdbNotFoundError)) throw error;
        throw new NotFoundException(
          `콘텐츠를 찾을 수 없습니다: ${type}/${tmdbId}`,
        );
      });
    signal?.throwIfAborted();
    return this.saveFromTmdb(tmdbData, type);
  }

  /**
   * 상세: 저장된 값이 있으면 바로 반환하고, 오래됐으면 백그라운드에서 갱신한다.
   * 72시간~30일 사이의 갱신은 화면을 띄운 브라우저가 refreshStaleDetail로 요청한다.
   * 캐시 미스(신규 콘텐츠)인 경우만 동기 호출
   */
  async getContentDetail(tmdbId: number, type: 'movie' | 'tv') {
    this.assertValidTmdbId(tmdbId);

    // DB에서 기존 캐시 확인
    const cached = await this.contentRepo.findOne({
      where: { tmdbId, contentType: type },
    });

    if (cached && cached.credits !== null) {
      if (this.isOlderThan(cached, CONTENT_DETAIL_READ_REFRESH_MS)) {
        this.refreshInBackground(tmdbId, type);
      }
      return this.toDetailResponse(cached);
    }

    // 상세가 비어 있어도 TMDB에서 삭제된 작품이면 다시 물어보지 않는다.
    if (cached && this.isRecentlyRemoved(tmdbId, type)) {
      return this.toDetailResponse(cached);
    }

    // 캐시 미스(신규 콘텐츠): 동기 호출
    if (!cached) {
      this.throwIfRecentlyMissing(tmdbId, type);
    }

    try {
      return await this.fetchAndSave(tmdbId, type, !cached);
    } catch (error) {
      if (cached) {
        this.logger.warn(
          `상세 보강 실패, 기존 콘텐츠 반환 (${type}:${tmdbId}): ${error instanceof Error ? error.message : String(error)}`,
        );
        return this.toDetailResponse(cached);
      }
      throw error;
    }
  }

  /**
   * 저장된 작품이 72시간을 넘겼으면 백그라운드 갱신을 시작한다. 끝나기를 기다리지 않는다.
   * 저장되지 않은 작품은 TMDB에서 받지 않는다.
   */
  async refreshStaleDetail(tmdbId: number, type: 'movie' | 'tv') {
    this.assertValidTmdbId(tmdbId);

    const stored = await this.contentRepo.findOne({
      where: { tmdbId, contentType: type },
      select: ['id', 'updatedAt'],
    });
    if (stored && this.isOlderThan(stored, CONTENT_DETAIL_TTL_MS)) {
      this.refreshInBackground(tmdbId, type);
    }
  }

  private isOlderThan(content: Content, ageMs: number): boolean {
    return Date.now() - new Date(content.updatedAt).getTime() >= ageMs;
  }

  private refreshInBackground(tmdbId: number, type: 'movie' | 'tv'): void {
    if (this.isRecentlyRemoved(tmdbId, type)) return;

    const key = this.getDetailCacheKey(tmdbId, type);
    if (this.refreshingIds.has(key)) {
      this.backgroundTasks?.skipped('content_detail_refresh');
      return;
    }
    this.refreshingIds.add(key);

    trackBackground(this.backgroundTasks, 'content_detail_refresh', () =>
      this.fetchAndSave(tmdbId, type, false),
    )
      .catch((error) => {
        this.logger.warn(
          `백그라운드 갱신 실패 (${key}): ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => this.refreshingIds.delete(key));
  }

  private async fetchAndSave(
    tmdbId: number,
    type: 'movie' | 'tv',
    rememberMissing: boolean,
  ) {
    return this.toDetailResponse(
      await this.refetchByTmdbId(tmdbId, type, rememberMissing),
    );
  }

  /** 저장된 값이 있어도 TMDB에서 새로 받아 저장한다. 기억해 둔 삭제 여부와 관계없이 요청한다. */
  async refetchByTmdbId(
    tmdbId: number,
    type: 'movie' | 'tv',
    rememberMissing = false,
  ): Promise<Content> {
    let tmdbData: TmdbItem;
    try {
      tmdbData = await this.tmdbService.getDetails(tmdbId, type);
    } catch (error) {
      // 일시 오류를 없는 작품으로 답하거나 기억하지 않는다.
      if (!(error instanceof TmdbNotFoundError)) throw error;
      if (rememberMissing) {
        this.rememberMissingDetail(tmdbId, type);
      } else {
        this.rememberRemovedDetail(tmdbId, type);
      }
      throw new NotFoundException(
        `콘텐츠를 찾을 수 없습니다: ${type}/${tmdbId}`,
      );
    }

    if (!tmdbData || !tmdbData.id) {
      if (rememberMissing) {
        this.rememberMissingDetail(tmdbId, type);
      }
      throw new NotFoundException(
        `콘텐츠를 찾을 수 없습니다: ${type}/${tmdbId}`,
      );
    }

    this.removedDetailCache.delete(this.getDetailCacheKey(tmdbId, type));

    const content = await this.upsertFromTmdb(tmdbData, type);
    // save()는 바뀐 column이 없으면 UPDATE하지 않는다. 받은 정보가 그대로여도 확인한 시각을 남긴다.
    content.updatedAt = new Date();
    content.watchProviders = tmdbData['watch/providers']?.results?.KR ?? null;
    content.credits = tmdbData.credits?.cast?.slice(0, 20) ?? [];
    return this.contentRepo.save(content);
  }

  private async toDetailResponse(
    content: Content,
    watchProviders = content.watchProviders ?? null,
    credits = content.credits ?? [],
  ) {
    const response = {
      ...content,
      watchProviders,
      credits,
    };
    const searchIndexable = await this.indexingService.isContentSearchIndexable(
      content.id,
    );

    return {
      ...response,
      searchIndexable,
    };
  }

  private assertValidTmdbId(tmdbId: number): void {
    if (!Number.isInteger(tmdbId) || tmdbId <= 0 || tmdbId > MAX_TMDB_ID) {
      throw new BadRequestException('유효하지 않은 TMDB ID입니다.');
    }
  }

  private getDetailCacheKey(tmdbId: number, type: 'movie' | 'tv'): string {
    return `${type}:${tmdbId}`;
  }

  private throwIfRecentlyMissing(tmdbId: number, type: 'movie' | 'tv'): void {
    const key = this.getDetailCacheKey(tmdbId, type);
    const expiresAt = this.missingDetailCache.get(key);
    if (!expiresAt) return;

    if (Date.now() < expiresAt) {
      throw new NotFoundException(
        `콘텐츠를 찾을 수 없습니다: ${type}/${tmdbId}`,
      );
    }

    this.missingDetailCache.delete(key);
  }

  private rememberMissingDetail(tmdbId: number, type: 'movie' | 'tv'): void {
    this.missingDetailCache.set(
      this.getDetailCacheKey(tmdbId, type),
      Date.now() + NEGATIVE_DETAIL_CACHE_TTL_MS,
    );
  }

  private isRecentlyRemoved(tmdbId: number, type: 'movie' | 'tv'): boolean {
    const key = this.getDetailCacheKey(tmdbId, type);
    const expiresAt = this.removedDetailCache.get(key);
    if (expiresAt === undefined) return false;
    if (Date.now() < expiresAt) return true;

    this.removedDetailCache.delete(key);
    return false;
  }

  private rememberRemovedDetail(tmdbId: number, type: 'movie' | 'tv'): void {
    const key = this.getDetailCacheKey(tmdbId, type);
    this.removedDetailCache.delete(key);
    this.removedDetailCache.set(key, Date.now() + CONTENT_DETAIL_TTL_MS);
    if (this.removedDetailCache.size > REMOVED_DETAIL_CACHE_LIMIT) {
      const [oldest] = this.removedDetailCache.keys();
      this.removedDetailCache.delete(oldest);
    }
  }

  /**
   * TMDB 데이터를 Content 엔티티로 변환하여 저장
   */
  private async saveFromTmdb(
    tmdbData: TmdbItem,
    type: 'movie' | 'tv',
  ): Promise<Content> {
    const content = this.contentRepo.create(
      this.mapTmdbToContent(tmdbData, type),
    );
    content.watchProviders = tmdbData['watch/providers']?.results?.KR ?? null;
    content.credits = tmdbData.credits?.cast?.slice(0, 20) ?? [];
    return this.contentRepo.save(content);
  }

  /**
   * TMDB 데이터를 Content 엔티티로 변환하여 upsert
   */
  private async upsertFromTmdb(
    tmdbData: TmdbItem,
    type: 'movie' | 'tv',
  ): Promise<Content> {
    const mapped = this.mapTmdbToContent(tmdbData, type);

    const existing = await this.contentRepo.findOne({
      where: { tmdbId: tmdbData.id, contentType: type },
    });

    if (existing) {
      const { adult: tmdbAdult, ...fieldsToUpdate } = mapped;
      Object.assign(existing, fieldsToUpdate);
      existing.adult = existing.adult || (tmdbAdult ?? false);
      return this.contentRepo.save(existing);
    }

    const content = this.contentRepo.create(mapped);
    return this.contentRepo.save(content);
  }

  private mapTmdbToContent(
    tmdbData: TmdbItem,
    type: 'movie' | 'tv',
  ): Partial<Content> {
    const title = type === 'movie' ? tmdbData.title : tmdbData.name;
    const originalTitle =
      type === 'movie' ? tmdbData.original_title : tmdbData.original_name;
    const releaseDate =
      type === 'movie' ? tmdbData.release_date : tmdbData.first_air_date;

    // runtime: movie는 직접, tv는 episode_run_time 첫번째 값
    let runtime = tmdbData.runtime ?? null;
    if (type === 'tv' && !runtime && tmdbData.episode_run_time?.length) {
      runtime = tmdbData.episode_run_time[0];
    }

    // 감독 추출 (crew에서 job === 'Director')
    const director =
      tmdbData.credits?.crew
        ?.filter((c) => c.job === 'Director')
        .map((c) => c.name)
        .slice(0, 2)
        .join(', ') || null;

    // 제작 국가 추출
    const originCountryRaw =
      (
        tmdbData.origin_country ??
        tmdbData.production_countries?.map((c) => c.iso_3166_1) ??
        []
      ).join(', ') || null;
    const originCountry =
      originCountryRaw && originCountryRaw.length <= 100
        ? originCountryRaw
        : null;

    return {
      tmdbId: tmdbData.id,
      contentType: type,
      title: title ?? '',
      originalTitle: originalTitle ?? undefined,
      posterUrl: tmdbData.poster_path
        ? `${TMDB_IMAGE_BASE}/w500${tmdbData.poster_path}`
        : undefined,
      backdropUrl: tmdbData.backdrop_path
        ? `${TMDB_IMAGE_BASE}/original${tmdbData.backdrop_path}`
        : undefined,
      overview: tmdbData.overview ?? undefined,
      releaseDate: releaseDate ? new Date(releaseDate) : undefined,
      voteAverage: tmdbData.vote_average ?? undefined,
      voteCount: tmdbData.vote_count ?? 0,
      genres: (tmdbData.genres ?? []).map((g) => ({
        id: g.id,
        name: GENRE_NAME_MAP[g.id] ?? g.name,
      })),
      runtime: runtime ?? undefined,
      director,
      originCountry,
      adult: tmdbData.adult ?? false,
    };
  }
}
