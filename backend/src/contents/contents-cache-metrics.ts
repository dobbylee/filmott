import { Injectable } from '@nestjs/common';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { AdultContentService } from './services/adult-content.service';
import { ContentCatalogService } from './services/content-catalog.service';
import { PersonCatalogService } from './services/person-catalog.service';

/** contents 모듈이 소유한 메모리 cache의 크기를 scrape 시점에 읽게 등록한다. */
@Injectable()
export class ContentsCacheMetrics {
  constructor(
    cacheMetrics: CacheMetrics,
    personCatalog: PersonCatalogService,
    contentCatalog: ContentCatalogService,
    adultContent: AdultContentService,
  ) {
    cacheMetrics.register('person_detail', {
      entries: () => personCatalog.personCacheSizes().detail.entries,
      bytes: () => personCatalog.personCacheSizes().detail.bytes,
    });
    cacheMetrics.register('person_credits', {
      entries: () => personCatalog.personCacheSizes().credits.entries,
      bytes: () => personCatalog.personCacheSizes().credits.bytes,
    });
    cacheMetrics.register('content_missing_detail', {
      entries: () => contentCatalog.missingDetailCacheSize(),
    });
    cacheMetrics.register('content_removed_detail', {
      entries: () => contentCatalog.removedDetailCacheSize(),
    });
    cacheMetrics.register('adult_blocked_ids', {
      entries: () => adultContent.blockedIdsCacheSize(),
    });
  }
}
