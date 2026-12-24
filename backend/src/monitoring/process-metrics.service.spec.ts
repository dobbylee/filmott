import { getHeapStatistics } from 'node:v8';
import { MetricsRegistry } from './metrics-registry';
import {
  ProcessMetricsService,
  processStartTimeSeconds,
} from './process-metrics.service';

describe('프로세스 메모리 계측', () => {
  afterEach(() => jest.restoreAllMocks());

  it('scrape마다 현재 프로세스 메모리 값을 고정된 세 gauge로 제공해야 한다', async () => {
    const memory = process.memoryUsage();
    const heap = jest.spyOn(process, 'memoryUsage');
    heap.mockReturnValue({ ...memory, heapUsed: 1234 });
    process.memoryUsage.rss = jest.fn().mockReturnValue(5678);
    const service = new ProcessMetricsService(new MetricsRegistry());
    const first = await service.metrics();
    expect(first).toContain('filmott_node_heap_used_bytes 1234\n');
    expect(first).toContain('filmott_process_resident_memory_bytes 5678\n');
    expect(first).toContain(
      `filmott_node_heap_limit_bytes ${getHeapStatistics().heap_size_limit}\n`,
    );
    expect(
      first
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.split(' ')[0])
        .sort(),
    ).toEqual([
      'filmott_node_heap_limit_bytes',
      'filmott_node_heap_used_bytes',
      'filmott_process_resident_memory_bytes',
      'filmott_process_start_time_seconds',
    ]);
    expect(first).not.toContain('{');
    heap.mockReturnValue({ ...memory, heapUsed: 2345 });
    expect(await service.metrics()).toContain(
      'filmott_node_heap_used_bytes 2345\n',
    );
  });

  it('독립 앱 인스턴스가 전역 registry에 중복 등록하지 않아야 한다', async () => {
    for (const service of [
      new ProcessMetricsService(new MetricsRegistry()),
      new ProcessMetricsService(new MetricsRegistry()),
    ]) {
      expect(await service.metrics()).toContain(
        '# TYPE filmott_node_heap_used_bytes gauge',
      );
    }
  });

  it('프로세스 시작 시각을 부팅 때 한 번 정해 scrape 시각과 무관하게 같은 값으로 제공해야 한다', async () => {
    const startedAt = processStartTimeSeconds();
    // 실제 프로세스 시작(uptime으로 역산)과 2초 안에서 맞아야 한다.
    expect(
      Math.abs(startedAt - (Date.now() / 1000 - process.uptime())),
    ).toBeLessThan(2);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    const service = new ProcessMetricsService(new MetricsRegistry());
    const line = `filmott_process_start_time_seconds ${startedAt}\n`;
    expect(await service.metrics()).toContain(line);
    // scrape 시각이 한 시간 뒤로 가도, 다른 앱 인스턴스를 만들어도 값은 같다.
    now.mockReturnValue(Date.now() + 3_600_000);
    expect(await service.metrics()).toContain(line);
    expect(
      await new ProcessMetricsService(new MetricsRegistry()).metrics(),
    ).toContain(line);
    expect(await service.metrics()).toContain(
      '# TYPE filmott_process_start_time_seconds gauge',
    );
  });
});
