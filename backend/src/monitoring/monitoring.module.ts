import { Module } from '@nestjs/common';
import { BackgroundTaskMetrics } from './background-task-metrics';
import { CacheMetrics } from './cache-metrics';
import { HttpResponseMetrics } from './http-response-metrics';
import { MetricsRegistry } from './metrics-registry';
import { ProcessMetricsController } from './process-metrics.controller';
import { ProcessMetricsService } from './process-metrics.service';

@Module({
  controllers: [ProcessMetricsController],
  providers: [
    MetricsRegistry,
    ProcessMetricsService,
    CacheMetrics,
    BackgroundTaskMetrics,
    HttpResponseMetrics,
  ],
  exports: [MetricsRegistry, CacheMetrics, BackgroundTaskMetrics],
})
export class MonitoringModule {}
