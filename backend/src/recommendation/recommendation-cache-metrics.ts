import { Injectable } from '@nestjs/common';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { RelatedContentService } from './related-content.service';

/** recommendation 모듈이 소유한 메모리 cache의 크기를 scrape 시점에 읽게 등록한다. */
@Injectable()
export class RecommendationCacheMetrics {
  constructor(
    cacheMetrics: CacheMetrics,
    relatedContent: RelatedContentService,
  ) {
    cacheMetrics.register('related_content', {
      entries: () => relatedContent.cacheSizes().entries,
    });
    cacheMetrics.register('related_content_in_flight', {
      entries: () => relatedContent.cacheSizes().inFlight,
    });
  }
}
