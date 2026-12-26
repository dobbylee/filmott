import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import * as Sentry from '@sentry/nestjs';
import { Repository } from 'typeorm';
import { summarizeExternalApiError } from '../../common/external-api-error.util';
import { OTT_PROVIDERS } from '../../common/ott-providers';
import { Content } from '../../contents/content.entity';
import { ContentCatalogService } from '../../contents/services/content-catalog.service';
import { RevalidateService } from '../../integrations/frontend-cache/revalidate.service';
import {
  STREAMING_API_NAME,
  StreamingAvailabilityService,
  type StreamingShow,
  type UpcomingChange,
} from '../../integrations/streaming-availability/streaming-availability.service';
import {
  TmdbNotFoundError,
  TmdbService,
} from '../../integrations/tmdb/tmdb.service';
import {
  BackgroundTaskMetrics,
  trackBackground,
} from '../../monitoring/background-task-metrics';
import { ContentMetadataService } from '../../recommendation/content-metadata.service';
import {
  HIGHLIGHT_SERVICES,
  UPCOMING_LIST_KEY,
  popularListKey,
  toKoreanDate,
} from '../highlights.constants';
import { StreamingHighlight } from '../streaming-highlight.entity';

const DAY_MS = 24 * 60 * 60 * 1000;
const NEW_WORK_DAYS = 365;
/** 한국 작품은 조금 지난 것도 새로 들어오면 알릴 만하다. */
const NEW_KOREAN_WORK_DAYS = 3 * 365;
const UPCOMING_LIMIT = 30;

type HighlightDraft = Pick<
  StreamingHighlight,
  'service' | 'contentId' | 'releaseDate' | 'season'
> & {
  /** AI 추천용 metadata를 만들 작품. 저장하지 않는다. */
  recommendable: boolean;
};

export interface HighlightsRefreshResult {
  saved: number;
  failedLists: string[];
}

@Injectable()
export class HighlightsSyncService {
  private readonly logger = new Logger(HighlightsSyncService.name);
  private running?: Promise<HighlightsRefreshResult>;

  constructor(
    @InjectRepository(StreamingHighlight)
    private readonly highlightRepo: Repository<StreamingHighlight>,
    private readonly streamingService: StreamingAvailabilityService,
    private readonly contentCatalogService: ContentCatalogService,
    private readonly tmdbService: TmdbService,
    private readonly revalidateService: RevalidateService,
    private readonly metadataService: ContentMetadataService,
    @Optional() private readonly backgroundTasks?: BackgroundTaskMetrics,
  ) {}

  @Cron('30 5 * * *', { name: 'streaming-highlights', timeZone: 'Asia/Seoul' })
  async scheduleRefresh(): Promise<void> {
    await trackBackground(
      this.backgroundTasks,
      'streaming_highlights',
      async () => {
        if (!this.streamingService.isConfigured()) {
          this.logger.warn(
            'STREAMING_AVAILABILITY_API_KEY가 없어 OTT 인기작 수집을 건너뜁니다.',
          );
          return undefined;
        }
        return this.refresh();
      },
      (result) => (result === undefined ? 'skipped' : 'succeeded'),
    );
  }

  /** 이미 수집 중이면 그 결과를 함께 기다린다. 외부 API 호출 한도를 아낀다. */
  refresh(): Promise<HighlightsRefreshResult> {
    this.running ??= this.collectAll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** 관리자 요청용. nginx 제한(30초) 안에 끝나지 않으면 수집을 이어 두고 먼저 응답한다. */
  async refreshWithin(
    timeoutMs: number,
  ): Promise<HighlightsRefreshResult | { running: true }> {
    const refresh = this.refresh();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ running: true }>((resolve) => {
      timer = setTimeout(() => resolve({ running: true }), timeoutMs);
    });
    try {
      // 먼저 응답한 뒤의 실패는 collectAll이 이미 로그와 Sentry에 남긴다.
      return await Promise.race([refresh, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 목록마다 따로 받아 교체한다. 실패하거나 비어 온 목록은 이전 것을 남긴다.
   * 저장한 작품이 하나도 없으면 던진다.
   */
  private async collectAll(): Promise<HighlightsRefreshResult> {
    if (!this.streamingService.isConfigured()) {
      throw new ServiceUnavailableException(
        'STREAMING_AVAILABILITY_API_KEY가 설정되지 않았습니다.',
      );
    }

    const lists: [string, () => Promise<HighlightDraft[]>][] = [
      ...HIGHLIGHT_SERVICES.flatMap(({ apiId, ottId }) =>
        (['tv', 'movie'] as const).map(
          (type): [string, () => Promise<HighlightDraft[]>] => [
            popularListKey(ottId, type),
            () => this.collectPopular(apiId, ottId, type),
          ],
        ),
      ),
      [UPCOMING_LIST_KEY, () => this.collectUpcoming()],
    ];

    let saved = 0;
    const recommendableIds = new Set<number>();
    const failedLists: string[] = [];
    let firstFailure: Record<string, unknown> | undefined;
    for (const [listKey, collect] of lists) {
      try {
        const drafts = await collect();
        if (drafts.length > 0) await this.replaceList(listKey, drafts);
        saved += drafts.length;
        for (const { recommendable, contentId } of drafts) {
          if (recommendable) recommendableIds.add(contentId);
        }
      } catch (error) {
        failedLists.push(listKey);
        const summary = {
          ...summarizeExternalApiError(STREAMING_API_NAME, error),
          listKey,
        };
        this.logger.error('OTT 목록 수집 실패, 이전 목록 유지', summary);
        firstFailure ??= summary;
      }
    }

    // 응답 형식이 바뀌면 오류 없이 모두 비므로, 저장한 것이 없으면 실패로 본다.
    if (saved === 0) {
      firstFailure ??= { message: 'OTT 목록이 모두 비어 있습니다.' };
    }
    // 키 만료나 장애면 모든 목록이 함께 실패하므로 한 번만 보고한다.
    if (firstFailure) {
      Sentry.captureException({ ...firstFailure, failedLists });
    }
    if (saved === 0) {
      throw new BadGatewayException('OTT 인기작 수집에 실패했습니다.');
    }
    await this.revalidateService.revalidatePath('/', ['rankings']);
    this.logger.log('OTT 인기작·공개 예정작 저장', { saved, failedLists });
    // 새 인기작이 AI 추천 후보에 들어오게 한다.
    this.metadataService.cacheCollectedInBackground([...recommendableIds]);
    return { saved, failedLists };
  }

  private async collectPopular(
    apiId: string,
    ottId: string,
    type: 'movie' | 'tv',
  ): Promise<HighlightDraft[]> {
    const shows = await this.streamingService.getTopShows(apiId, type);
    // 국내 제공 정보에 없는 옛 작품은 제목이 비슷한 다른 작품이 연결된 경우가 많다.
    // 신작은 제공 정보가 늦게 들어오므로 남긴다.
    const accepts = (content: Content, show: StreamingShow) =>
      Boolean(content.posterUrl) &&
      (this.isProvidedBy(content, ottId) || this.isNewWork(content, show.year));

    const drafts = await this.collectEach(shows, async (show) => {
      const content = await this.findContent(show, accepts);
      return (
        content && {
          service: ottId,
          contentId: content.id,
          releaseDate: null,
          season: null,
          // metadata는 한 번 만들면 다시 만들지 않으므로, 설명에 넣을 국내 제공 정보가
          // 아직 없는 신작은 준비하지 않는다.
          recommendable: (content.watchProviders?.flatrate?.length ?? 0) > 0,
        }
      );
    });
    return this.uniqueByContent(drafts);
  }

  private async collectUpcoming(): Promise<HighlightDraft[]> {
    const shows = await this.streamingService.getUpcoming('show');
    const seasons = await this.streamingService.getUpcoming('season');
    const today = toKoreanDate(new Date());
    const changes = [
      ...shows.map((item) => ({ ...item, season: null })),
      // 첫 시즌은 작품 목록에 이미 있다.
      ...seasons.filter(({ season }) => season !== null && season > 1),
    ].sort((a, b) => a.timestamp - b.timestamp);
    const accepts = (content: Content, change: UpcomingChange) =>
      Boolean(content.posterUrl && content.overview?.trim()) &&
      (change.season !== null || this.isNewWork(content, change.year));

    const drafts = await this.collectEach(changes, async (change) => {
      const service = HIGHLIGHT_SERVICES.find(
        ({ apiId }) => apiId === change.serviceId,
      );
      const releaseDate = toKoreanDate(new Date(change.timestamp * 1000));
      if (!service || releaseDate < today) return null;

      const content = await this.findContent(change, accepts);
      if (!content || !(await this.isNewSeason(change))) return null;
      return {
        service: service.ottId,
        contentId: content.id,
        releaseDate,
        season: change.season,
        korean: this.isKorean(content),
      };
    });

    return this.uniqueByContent(drafts)
      .sort(
        (a, b) =>
          a.releaseDate.localeCompare(b.releaseDate) ||
          Number(b.korean) - Number(a.korean),
      )
      .slice(0, UPCOMING_LIMIT)
      .map(({ service, contentId, releaseDate, season }) => ({
        service,
        contentId,
        releaseDate,
        season,
        // 아직 볼 수 없다.
        recommendable: false,
      }));
  }

  /**
   * 작품 하나의 조회 실패는 그 작품만 뺀다. 넷 중 하나보다 많이 실패하면 장애로 보고
   * 던져서, 온전한 이전 목록이 짧은 목록으로 바뀌지 않게 한다.
   */
  private async collectEach<T, R>(
    items: T[],
    collect: (item: T) => Promise<R | null>,
  ): Promise<R[]> {
    const collected: R[] = [];
    let failed = 0;
    for (const item of items) {
      try {
        const result = await collect(item);
        if (result !== null) collected.push(result);
      } catch (error) {
        // TMDB에서 지워진 작품은 장애가 아니다.
        if (
          error instanceof NotFoundException ||
          error instanceof TmdbNotFoundError
        ) {
          continue;
        }
        failed++;
        this.logger.warn(
          '작품 조회 실패, 목록에서 제외',
          summarizeExternalApiError('TMDB', error),
        );
        if (failed * 4 > items.length) throw error;
      }
    }
    return collected;
  }

  private uniqueByContent<T extends { contentId: number }>(drafts: T[]): T[] {
    const seen = new Set<number>();
    return drafts.filter(
      ({ contentId }) => !seen.has(contentId) && seen.add(contentId),
    );
  }

  /** 지난 시즌이 새로 입고되는 경우를 뺀다. */
  private async isNewSeason(change: UpcomingChange): Promise<boolean> {
    if (change.season === null) return true;
    const { seasons } = await this.tmdbService.getDetails(change.tmdbId, 'tv');
    const airDate = seasons?.find(
      ({ season_number }) => season_number === change.season,
    )?.air_date;
    // 아직 TMDB에 날짜가 없는 시즌은 방영 전이다.
    return !airDate || airDate >= this.daysAgo(NEW_WORK_DAYS);
  }

  private isNewWork(content: Content, year: number | null): boolean {
    // date 컬럼은 문자열로 읽히지만 방금 저장한 엔티티는 Date일 수 있다.
    const released: unknown = content.releaseDate;
    const date =
      released instanceof Date
        ? released.toISOString().slice(0, 10)
        : typeof released === 'string' && released
          ? released.slice(0, 10)
          : year === null
            ? null
            : `${year}-01-01`;
    return (
      date !== null &&
      date >=
        this.daysAgo(
          this.isKorean(content) ? NEW_KOREAN_WORK_DAYS : NEW_WORK_DAYS,
        )
    );
  }

  private isKorean(content: Content): boolean {
    return content.originCountry?.includes('KR') ?? false;
  }

  private isProvidedBy(content: Content, ottId: string): boolean {
    const provider = OTT_PROVIDERS.find(({ id }) => id === ottId);
    return (
      content.watchProviders?.flatrate?.some(
        ({ provider_id }) => provider_id === provider?.tmdbProviderId,
      ) ?? false
    );
  }

  private daysAgo(days: number): string {
    return toKoreanDate(new Date(Date.now() - days * DAY_MS));
  }

  /**
   * 조건에 맞지 않으면 null. 저장된 값이 하루 넘은 것이면 새로 받아 한 번 더 본다.
   */
  private async findContent<T extends StreamingShow>(
    show: T,
    accepts: (content: Content, show: T) => boolean,
  ): Promise<Content | null> {
    let content = await this.contentCatalogService.findOrFetchByTmdbId(
      show.tmdbId,
      show.type,
    );
    if (
      !accepts(content, show) &&
      Date.now() - new Date(content.updatedAt).getTime() > DAY_MS
    ) {
      content = await this.contentCatalogService.refetchByTmdbId(
        show.tmdbId,
        show.type,
      );
    }
    return !content.adult && accepts(content, show) ? content : null;
  }

  private async replaceList(
    listKey: string,
    drafts: HighlightDraft[],
  ): Promise<void> {
    const fetchedAt = new Date();
    await this.highlightRepo.manager.transaction(async (manager) => {
      // 배포 중 두 슬롯이 같은 목록을 바꾸면 unique 위반이 나므로 차례로 바꾼다.
      // advisory lock은 TypeORM에 없어 raw SQL을 쓴다. 트랜잭션이 끝나면 풀린다.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `streaming_highlights:${listKey}`,
      ]);
      await manager.delete(StreamingHighlight, { listKey });
      await manager.insert(
        StreamingHighlight,
        drafts.map(({ service, contentId, releaseDate, season }, position) => ({
          service,
          contentId,
          releaseDate,
          season,
          listKey,
          position,
          fetchedAt,
        })),
      );
    });
  }
}
