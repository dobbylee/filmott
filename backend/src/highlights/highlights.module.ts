import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentsModule } from '../contents/contents.module';
import { FrontendCacheModule } from '../integrations/frontend-cache/frontend-cache.module';
import { StreamingAvailabilityModule } from '../integrations/streaming-availability/streaming-availability.module';
import { TmdbModule } from '../integrations/tmdb/tmdb.module';
import { MonitoringModule } from '../monitoring/monitoring.module';
import { RecommendationModule } from '../recommendation/recommendation.module';
import { HighlightsController } from './highlights.controller';
import { HighlightsQueryService } from './services/highlights-query.service';
import { HighlightsSyncService } from './services/highlights-sync.service';
import { StreamingHighlight } from './streaming-highlight.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([StreamingHighlight]),
    StreamingAvailabilityModule,
    TmdbModule,
    ContentsModule,
    RecommendationModule,
    FrontendCacheModule,
    MonitoringModule,
  ],
  controllers: [HighlightsController],
  providers: [HighlightsSyncService, HighlightsQueryService],
})
export class HighlightsModule {}
