import * as Sentry from '@sentry/nestjs';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { summarizeExternalApiError } from '../common/external-api-error.util';
import { ContentCatalogService } from '../contents/services/content-catalog.service';
import { TmdbService } from '../integrations/tmdb/tmdb.service';
import {
  BackgroundTaskMetrics,
  trackBackground,
} from '../monitoring/background-task-metrics';
import { ContentMetadataService } from './content-metadata.service';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TMDB_CALL_DELAY_MS = 250;

/** 최근 6개월에 방영을 시작한 한국 TV를 미리 저장해 AI 추천 후보로 쓴다. */
@Injectable()
export class KoreanTvDiscoveryService {
  private readonly logger = new Logger(KoreanTvDiscoveryService.name);

  constructor(
    private readonly tmdbService: TmdbService,
    private readonly contentCatalogService: ContentCatalogService,
    private readonly metadataService: ContentMetadataService,
    @Optional() private readonly backgroundTasks?: BackgroundTaskMetrics,
  ) {}

  @Cron('0 7 * * *', { name: 'korean-tv-discover', timeZone: 'Asia/Seoul' })
  async fetchKoreanTvDiscover(): Promise<void> {
    return trackBackground(this.backgroundTasks, 'ranking_korean_tv', () =>
      this.discover(),
    );
  }

  private async discover(): Promise<void> {
    this.logger.log('Fetching Korean TV Discover');

    try {
      const today = new Date();
      const sixMonthsAgo = new Date(today);
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

      const airDateLte = today.toLocaleDateString('en-CA', {
        timeZone: 'Asia/Seoul',
      });
      const airDateGte = sixMonthsAgo.toLocaleDateString('en-CA', {
        timeZone: 'Asia/Seoul',
      });

      // 1-2 페이지 순차 수집
      const allResults: { id: number }[] = [];
      for (const page of [1, 2]) {
        const discoverData = await this.tmdbService.discoverByFilters('tv', {
          originCountry: 'KR',
          sort: 'first_air_date.desc',
          airDateLte,
          airDateGte,
          page,
        });
        allResults.push(
          ...discoverData.results.map((item) => ({ id: item.id })),
        );
        await sleep(TMDB_CALL_DELAY_MS);
      }

      this.logger.log(`Korean TV Discover: ${allResults.length}건 수집`);

      // contents 캐싱 (250ms 간격)
      const contentIds: number[] = [];
      let failCount = 0;
      for (const item of allResults) {
        try {
          const content = await this.contentCatalogService.findOrFetchByTmdbId(
            item.id,
            'tv',
          );
          contentIds.push(content.id);
        } catch {
          failCount++;
        }
        await sleep(TMDB_CALL_DELAY_MS);
      }

      this.logger.log(
        `Korean TV Discover: 수집 ${allResults.length}건, 캐싱 성공 ${contentIds.length}건, 실패 ${failCount}건`,
      );

      // metadata 비동기 캐싱
      this.metadataService.cacheCollectedInBackground(contentIds);
    } catch (error) {
      const errorSummary = summarizeExternalApiError('TMDB', error);
      this.logger.error('Failed to fetch Korean TV Discover', errorSummary);
      Sentry.captureException(errorSummary);
    }
  }
}
