import { PersonCatalogService } from './services/person-catalog.service';
import { ContentDiscoveryService } from './services/content-discovery.service';
import { AdultContentService } from './services/adult-content.service';
import { ContentCatalogService } from './services/content-catalog.service';
import { ContentIndexingService } from './services/content-indexing.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Content } from './content.entity';
import { Ranking } from './ranking.entity';
import { ContentsController } from './contents.controller';
import { TmdbModule } from '../integrations/tmdb/tmdb.module';
import { FrontendCacheModule } from '../integrations/frontend-cache/frontend-cache.module';
import { MonitoringModule } from '../monitoring/monitoring.module';
import { ContentsCacheMetrics } from './contents-cache-metrics';

@Module({
  imports: [
    TypeOrmModule.forFeature([Content, Ranking]),
    TmdbModule,
    FrontendCacheModule,
    MonitoringModule,
  ],
  controllers: [ContentsController],
  providers: [
    PersonCatalogService,
    ContentDiscoveryService,
    AdultContentService,
    ContentIndexingService,
    ContentCatalogService,
    ContentsCacheMetrics,
  ],
  exports: [ContentDiscoveryService, ContentCatalogService],
})
export class ContentsModule {}
