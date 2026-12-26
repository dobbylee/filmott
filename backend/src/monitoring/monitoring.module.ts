import { Module } from '@nestjs/common';
import { TmdbModule } from '../integrations/tmdb/tmdb.module';
import { BackgroundTaskMetrics } from './background-task-metrics';
import { CacheMetrics } from './cache-metrics';
import { HttpResponseMetrics } from './http-response-metrics';
import { MetricsRegistry } from './metrics-registry';
import { ProcessMetricsController } from './process-metrics.controller';
import { ProcessMetricsService } from './process-metrics.service';
import { TmdbRequestMetrics } from './tmdb-request-metrics';

@Module({
  imports: [TmdbModule],
  controllers: [ProcessMetricsController],
  providers: [
    MetricsRegistry,
    ProcessMetricsService,
    CacheMetrics,
    BackgroundTaskMetrics,
    HttpResponseMetrics,
    TmdbRequestMetrics,
  ],
  exports: [MetricsRegistry, CacheMetrics, BackgroundTaskMetrics],
})
export class MonitoringModule {}
