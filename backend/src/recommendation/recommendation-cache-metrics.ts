import { Injectable } from '@nestjs/common';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { RelatedContentService } from './related-content.service';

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
