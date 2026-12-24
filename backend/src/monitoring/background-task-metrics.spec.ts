import { Logger } from '@nestjs/common';
import {
  BACKGROUND_TASK_OUTCOMES,
  BACKGROUND_TASKS,
  BackgroundTaskMetrics,
  trackBackground,
} from './background-task-metrics';
import { METRIC_LABEL_VALUE_PATTERN } from './metric-labels';
import { MetricsRegistry } from './metrics-registry';

const sampleValues = async (registry: MetricsRegistry) =>
  Object.fromEntries(
    (await registry.registry.metrics())
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const index = line.lastIndexOf(' ');
        return [line.slice(0, index), Number(line.slice(index + 1))];
      }),
  ) as Record<string, number | undefined>;
const running = (values: Record<string, number | undefined>, task: string) =>
  values[`filmott_background_tasks_running{task="${task}"}`];
const runs = (
  values: Record<string, number | undefined>,
  task: string,
  outcome: string,
) =>
  values[
    `filmott_background_task_runs_total{task="${task}",outcome="${outcome}"}`
  ];

describe('background 작업 계측', () => {
  let registry: MetricsRegistry;
  let metrics: BackgroundTaskMetrics;

  beforeEach(() => {
    registry = new MetricsRegistry();
    metrics = new BackgroundTaskMetrics(registry);
  });
  afterEach(() => jest.restoreAllMocks());

  it('task·outcome label 값은 수집기 형식을 따르고 실행 전에도 모든 조합이 0으로 보여야 한다', async () => {
    const outcomes = new Set(
      Object.values(BACKGROUND_TASK_OUTCOMES).flatMap((values) => [...values]),
    );
    expect(
      [...BACKGROUND_TASKS, ...outcomes].filter(
        (value) => !METRIC_LABEL_VALUE_PATTERN.test(value),
      ),
    ).toEqual([]);
    const values = await sampleValues(registry);
    for (const task of BACKGROUND_TASKS) {
      expect(running(values, task)).toBe(0);
      for (const outcome of BACKGROUND_TASK_OUTCOMES[task])
        expect(runs(values, task, outcome)).toBe(0);
    }
    // 작업마다 실행 중 1개와 가능한 종료 상태만 series로 둔다.
    expect(Object.keys(values)).toHaveLength(
      BACKGROUND_TASKS.length +
        BACKGROUND_TASKS.reduce(
          (sum, task) => sum + BACKGROUND_TASK_OUTCOMES[task].length,
          0,
        ),
    );
  });

  it('실행 중에는 늘고 성공하면 줄이며 결과를 그대로 돌려줘야 한다', async () => {
    let resolve: (value: string) => void = () => undefined;
    const tracked = metrics.track(
      'ranking_metadata',
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    const during = running(await sampleValues(registry), 'ranking_metadata');
    resolve('결과');

    await expect(tracked).resolves.toBe('결과');
    expect(during).toBe(1);
    const values = await sampleValues(registry);
    expect(running(values, 'ranking_metadata')).toBe(0);
    expect(runs(values, 'ranking_metadata', 'succeeded')).toBe(1);
    expect(runs(values, 'ranking_metadata', 'failed')).toBe(0);
  });

  it('실패하면 줄이고 실패로 센 뒤 같은 오류를 다시 던져야 한다', async () => {
    const error = new Error('db down');
    await expect(
      metrics.track('ranking_metadata', () => Promise.reject(error)),
    ).rejects.toBe(error);
    // 동기 예외도 실패로 센다.
    await expect(
      metrics.track('ranking_metadata', () => {
        throw error;
      }),
    ).rejects.toBe(error);
    const values = await sampleValues(registry);
    expect(running(values, 'ranking_metadata')).toBe(0);
    expect(runs(values, 'ranking_metadata', 'failed')).toBe(2);
    expect(runs(values, 'ranking_metadata', 'succeeded')).toBe(0);
  });

  it('정상 종료 결과를 건너뜀으로 분류하고 시작 전 건너뜀도 셀 수 있어야 한다', async () => {
    await metrics.track(
      'ranking_daily_box_office',
      () => Promise.resolve(undefined),
      (result) => (result === undefined ? 'skipped' : 'succeeded'),
    );
    metrics.skipped('content_detail_refresh');
    const values = await sampleValues(registry);
    expect(running(values, 'ranking_daily_box_office')).toBe(0);
    expect(runs(values, 'ranking_daily_box_office', 'skipped')).toBe(1);
    expect(runs(values, 'ranking_daily_box_office', 'succeeded')).toBe(0);
    expect(runs(values, 'content_detail_refresh', 'skipped')).toBe(1);
    expect(running(values, 'content_detail_refresh')).toBe(0);
  });

  it('동기 작업도 성공·실패 뒤 실행 중 수가 0이어야 한다', async () => {
    expect(metrics.trackSync('person_cache_cleanup', () => 3)).toBe(3);
    expect(() =>
      metrics.trackSync('person_cache_cleanup', () => {
        throw new Error('broken');
      }),
    ).toThrow('broken');
    const values = await sampleValues(registry);
    expect(running(values, 'person_cache_cleanup')).toBe(0);
    expect(runs(values, 'person_cache_cleanup', 'succeeded')).toBe(1);
    expect(runs(values, 'person_cache_cleanup', 'failed')).toBe(1);
  });

  it('기록이 실패해도 작업 결과와 오류 전달은 바뀌지 않아야 한다', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const gauges = metrics as unknown as {
      running: { inc: () => void };
      runs: { inc: () => void };
    };
    jest.spyOn(gauges.running, 'inc').mockImplementation(() => {
      throw new Error('registry');
    });
    jest.spyOn(gauges.runs, 'inc').mockImplementation(() => {
      throw new Error('registry');
    });
    await expect(
      metrics.track('ranking_trending', () => Promise.resolve(1)),
    ).resolves.toBe(1);
    const error = new Error('job');
    await expect(
      metrics.track('ranking_trending', () => Promise.reject(error)),
    ).rejects.toBe(error);
    expect(() => metrics.skipped('content_detail_refresh')).not.toThrow();
    // 늘리지 못한 실행은 줄이지도 않아 음수가 되지 않는다.
    expect(running(await sampleValues(registry), 'ranking_trending')).toBe(0);
  });

  it('provider 없이 조립된 경우에도 작업은 그대로 실행되어야 한다', async () => {
    await expect(
      trackBackground(undefined, 'ranking_trending', () => Promise.resolve(7)),
    ).resolves.toBe(7);
  });
});
