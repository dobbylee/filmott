import { Module } from '@nestjs/common';
import { CacheMetrics } from './cache-metrics';
import { MetricsRegistry } from './metrics-registry';
import { ProcessMetricsController } from './process-metrics.controller';
import { ProcessMetricsService } from './process-metrics.service';

@Module({
  controllers: [ProcessMetricsController],
  providers: [MetricsRegistry, ProcessMetricsService, CacheMetrics],
  exports: [MetricsRegistry, CacheMetrics],
})
export class MonitoringModule {}
