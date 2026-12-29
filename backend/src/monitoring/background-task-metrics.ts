import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge } from '@prometheus-io/client';
import { MetricsRegistry } from './metrics-registry';

export type BackgroundTaskOutcome = 'succeeded' | 'failed' | 'skipped';

/**
 * label 값은 이 목록만 쓴다. 작업별 뜻은 ops/monitoring/README.md에 있다.
 * failed는 작업 밖으로 던져진 예외와 작업이 failed로 분류한 실행만 센다. 0이어도 "실패 없음"은 아니다.
 */
export const BACKGROUND_TASK_OUTCOMES = {
  recommendation_metadata: ['succeeded', 'failed'],
  ranking_metadata: ['succeeded', 'failed'],
  content_detail_refresh: ['succeeded', 'failed', 'skipped'],
  ranking_korean_tv: ['succeeded', 'failed'],
  streaming_highlights: ['succeeded', 'failed', 'skipped'],
  person_cache_cleanup: ['succeeded', 'failed'],
  refresh_token_cleanup: ['succeeded', 'failed'],
} as const satisfies Record<string, readonly BackgroundTaskOutcome[]>;

export type BackgroundTask = keyof typeof BACKGROUND_TASK_OUTCOMES;
type SkippableTask = {
  [K in BackgroundTask]: 'skipped' extends (typeof BACKGROUND_TASK_OUTCOMES)[K][number]
    ? K
    : never;
}[BackgroundTask];
/** 정상 종료한 실행을 다시 분류할 때 그 작업이 낼 수 있는 종료 상태만 허용한다. */
type CompletedOutcome<K extends BackgroundTask> =
  (typeof BACKGROUND_TASK_OUTCOMES)[K][number];

export const BACKGROUND_TASKS = Object.keys(
  BACKGROUND_TASK_OUTCOMES,
) as BackgroundTask[];

/** 계측 실패가 작업이나 그 결과·오류 전달을 바꾸지 않도록 기록 예외는 삼키고 경고만 남긴다. */
@Injectable()
export class BackgroundTaskMetrics {
  private readonly logger = new Logger(BackgroundTaskMetrics.name);
  private readonly running: Gauge<'task'>;
  private readonly runs: Counter<'task' | 'outcome'>;

  constructor(metricsRegistry: MetricsRegistry) {
    const registers = [metricsRegistry.registry];
    this.running = new Gauge({
      name: 'filmott_background_tasks_running',
      help: 'Background tasks currently running, by task.',
      labelNames: ['task'],
      registers,
    });
    this.runs = new Counter({
      name: 'filmott_background_task_runs_total',
      help: 'Finished background task runs, by task and outcome. failed counts only errors thrown out of the task and runs a task classifies as failed; errors a task catches and only logs or reports to Sentry, and batches with failed items, count as succeeded.',
      labelNames: ['task', 'outcome'],
      registers,
    });
    // 아직 실행되지 않은 작업도 0으로 보여 rate와 실행 중 그래프가 끊기지 않게 한다.
    for (const task of BACKGROUND_TASKS) {
      this.running.set({ task }, 0);
      for (const outcome of BACKGROUND_TASK_OUTCOMES[task])
        this.runs.inc({ task, outcome }, 0);
    }
  }

  /** 결과와 오류는 그대로 돌려준다. outcomeOf는 정상 종료한 결과를 다시 분류할 때 쓴다(예: 건너뜀). */
  async track<K extends BackgroundTask, T>(
    task: K,
    work: () => Promise<T>,
    outcomeOf?: (result: T) => CompletedOutcome<K>,
  ): Promise<T> {
    const finish = this.start(task);
    let result: T;
    try {
      result = await work();
    } catch (error) {
      finish('failed');
      throw error;
    }
    let outcome: BackgroundTaskOutcome = 'succeeded';
    try {
      if (outcomeOf) outcome = outcomeOf(result);
    } catch (error) {
      this.warn(task, error);
    }
    finish(outcome);
    return result;
  }

  trackSync<K extends BackgroundTask, T>(task: K, work: () => T): T {
    const finish = this.start(task);
    try {
      const result = work();
      finish('succeeded');
      return result;
    } catch (error) {
      finish('failed');
      throw error;
    }
  }

  /** 시작하지 않고 건너뛴 실행을 센다(예: 같은 작업이 이미 실행 중). */
  skipped(task: SkippableTask): void {
    this.safely(task, () => this.runs.inc({ task, outcome: 'skipped' }));
  }

  private start(
    task: BackgroundTask,
  ): (outcome: BackgroundTaskOutcome) => void {
    let counted = false;
    this.safely(task, () => {
      this.running.inc({ task });
      counted = true;
    });
    let finished = false;
    return (outcome) => {
      if (finished) return;
      finished = true;
      if (counted) this.safely(task, () => this.running.dec({ task }));
      this.safely(task, () => this.runs.inc({ task, outcome }));
    };
  }

  private safely(task: BackgroundTask, record: () => void): void {
    try {
      record();
    } catch (error) {
      this.warn(task, error);
    }
  }

  private warn(task: BackgroundTask, error: unknown): void {
    this.logger.warn(
      `background 작업 지표 기록 실패 (${task}): ${error instanceof Error ? error.name : 'unknown'}`,
    );
  }
}

/**
 * 계측 provider가 없는 조립(단위 테스트 등)에서도 같은 호출로 작업만 실행한다.
 * 운영 앱은 소유 모듈이 MonitoringModule을 import해 항상 provider를 받는다.
 */
export function trackBackground<K extends BackgroundTask, T>(
  metrics: BackgroundTaskMetrics | undefined,
  task: K,
  work: () => Promise<T>,
  outcomeOf?: (result: T) => CompletedOutcome<K>,
): Promise<T> {
  return metrics ? metrics.track(task, work, outcomeOf) : work();
}
