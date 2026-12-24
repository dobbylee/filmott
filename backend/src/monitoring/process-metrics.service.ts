import { Injectable } from '@nestjs/common';
import { getHeapStatistics } from 'node:v8';
import { Gauge, type Registry } from '@prometheus-io/client';
import { MetricsRegistry } from './metrics-registry';

/**
 * Node 프로세스 시작 시각(Unix 초, 소수 버림). performance.timeOrigin은 프로세스가 시작될 때
 * 정해지므로 Nest 초기화 시간이나 앱 인스턴스 수와 무관하게 프로세스마다 같은 값이다.
 */
export function processStartTimeSeconds(): number {
  return Math.floor(performance.timeOrigin / 1000);
}

@Injectable()
export class ProcessMetricsService {
  private readonly registry: Registry;

  constructor(metricsRegistry: MetricsRegistry) {
    this.registry = metricsRegistry.registry;
    new Gauge({
      name: 'filmott_node_heap_used_bytes',
      help: 'Bytes used by the application V8 heap.',
      registers: [this.registry],
      collect() {
        this.set(process.memoryUsage().heapUsed);
      },
    });
    new Gauge({
      name: 'filmott_node_heap_limit_bytes',
      help: 'Application V8 heap size limit in bytes.',
      registers: [this.registry],
      collect() {
        this.set(getHeapStatistics().heap_size_limit);
      },
    });
    new Gauge({
      name: 'filmott_process_resident_memory_bytes',
      help: 'Application process resident memory in bytes.',
      registers: [this.registry],
      collect() {
        this.set(process.memoryUsage.rss());
      },
    });
    // scrape는 active slot의 backend만 보므로 이 값은 active 프로세스가 재시작하거나
    // blue-green 전환으로 slot이 바뀔 때 변한다. 둘은 filmott_active_release_info로 구분한다.
    // 전환 때는 전환 시각이 아니라 그 slot의 시작 시각이고, 이전 slot으로 돌아가면 작아질 수 있다.
    new Gauge({
      name: 'filmott_process_start_time_seconds',
      help: 'Start time of the application process since unix epoch in seconds.',
      registers: [this.registry],
    }).set(processStartTimeSeconds());
  }

  metrics(): Promise<string> {
    return this.registry.metrics();
  }
}
