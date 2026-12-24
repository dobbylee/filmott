import { Module } from '@nestjs/common';
import { MetricsRegistry } from './metrics-registry';
import { ProcessMetricsController } from './process-metrics.controller';
import { ProcessMetricsService } from './process-metrics.service';

@Module({
  controllers: [ProcessMetricsController],
  providers: [MetricsRegistry, ProcessMetricsService],
  exports: [MetricsRegistry],
})
export class MonitoringModule {}
