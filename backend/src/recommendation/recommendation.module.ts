import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OpenAIModule } from '../integrations/openai/openai.module';
import { Content } from '../contents/content.entity';
import { TmdbModule } from '../integrations/tmdb/tmdb.module';
import { ContentsModule } from '../contents/contents.module';
import { ContentMetadata } from './content-metadata.entity';
import { ContentMetadataService } from './content-metadata.service';
import { KoreanTvDiscoveryService } from './korean-tv-discovery.service';
import { RecommendationSearchService } from './recommendation-search.service';
import { RecommendationCandidateService } from './recommendation-candidate.service';
import { RelatedContentsController } from './related-contents.controller';
import { RelatedContentService } from './related-content.service';
import { RecommendationCacheMetrics } from './recommendation-cache-metrics';
import { MonitoringModule } from '../monitoring/monitoring.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([ContentMetadata, Content]),
    OpenAIModule,
    TmdbModule,
    ContentsModule,
    MonitoringModule,
  ],
  controllers: [RelatedContentsController],
  providers: [
    RelatedContentService,
    ContentMetadataService,
    KoreanTvDiscoveryService,
    RecommendationSearchService,
    RecommendationCandidateService,
    RecommendationCacheMetrics,
  ],
  exports: [
    ContentMetadataService,
    RecommendationSearchService,
    RecommendationCandidateService,
  ],
})
export class RecommendationModule {}
