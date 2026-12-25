import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge } from '@prometheus-io/client';
import { MetricsRegistry } from './metrics-registry';

export type BackgroundTaskOutcome =
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'empty';

/**
 * 요청 응답과 분리돼 도는 작업과 각 작업이 낼 수 있는 종료 상태. label 값은 이 목록만 쓴다.
 *
 * 한계: failed는 작업 밖으로 던져진 예외와 아래에 적은 분류만 센다. 작업 안에서 잡아
 * 로그·Sentry로만 남기는 오류와 일부(또는 전부) 항목이 실패한 batch는 succeeded로 센다.
 * 그런 실패는 Sentry·로그로 본다. failed series가 0이어도 "실패 없음"을 뜻하지 않는다.
 *
 * recommendation_metadata·ranking_metadata: 추천·랭킹 뒤 metadata 배치 캐싱(fire-and-forget).
 *   failed는 배치 시작 전 DB 조회가 실패할 때만 오른다. 항목별 실패는 succeeded에 묻힌다.
 * content_detail_refresh: TTL이 지난 작품 상세의 백그라운드 갱신. TMDB·저장 오류는 던져지므로
 *   failed가 오른다. 같은 작품이 이미 갱신 중이면 skipped.
 * ranking_daily_box_office·ranking_weekly_box_office: KOBIS 박스오피스 cron. 수집 실패는
 *   sync 서비스가 warn/report 정책으로 삼키고 빈 배열을 돌려주는데, KOBIS가 아직 집계를 내지
 *   않아 목록이 비어도 정상 응답으로 빈 배열이 온다. 둘은 반환값으로 구분할 수 없으므로
 *   failed가 아닌 empty(저장한 랭킹 없음)로 센다. 재시도 cron의 랭킹 수 확인(DB)이 실패하면
 *   daily·weekly 모두 failed다. 재시도 cron이 이미 충분한 랭킹을 확인하고 건너뛰면 skipped.
 * ranking_trending·ranking_korean_tv: TMDB 트렌딩·한국 TV cron. 내부에서 오류를 모두 삼키므로
 *   failed는 사실상 오르지 않는다(revalidate 등 바깥 단계의 예외만).
 * streaming_highlights: OTT 인기작·공개 예정작 cron. 저장한 작품이 없으면 failed, 일부 목록만
 *   실패하면 succeeded(Sentry로 보고)다. API 키가 없으면 skipped.
 * person_cache_cleanup: 인물 cache 만료 정리 cron(동기, 예외 시에만 failed).
 * refresh_token_cleanup: 만료 refresh token 삭제 cron. DB 오류는 던져지므로 failed가 오른다.
 */
export const BACKGROUND_TASK_OUTCOMES = {
  recommendation_metadata: ['succeeded', 'failed'],
  ranking_metadata: ['succeeded', 'failed'],
  content_detail_refresh: ['succeeded', 'failed', 'skipped'],
  ranking_daily_box_office: ['succeeded', 'failed', 'skipped', 'empty'],
  ranking_weekly_box_office: ['succeeded', 'failed', 'skipped', 'empty'],
  ranking_trending: ['succeeded', 'failed'],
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

/**
 * background 작업의 실행 중 수와 종료 상태별 횟수를 기록한다.
 * 실행 중 수는 시작에서 늘리고 성공·실패·건너뜀 어느 쪽으로 끝나도 한 번만 줄인다.
 * 계측 실패가 작업이나 그 결과·오류 전달을 바꾸지 않도록 기록 예외는 삼키고 경고만 남긴다.
 */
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
      help: 'Finished background task runs, by task and outcome. failed counts only errors thrown out of the task and runs a task classifies as failed; errors a task catches and only logs or reports to Sentry, and batches with failed items, count as succeeded. empty: a box office run that saved no rankings (no KOBIS data yet, or a fetch failure the sync service swallowed).',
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

  /**
   * 비동기 작업을 감싸 실행 중 수와 종료 상태를 기록한다. 결과와 오류는 그대로 돌려준다.
   * outcomeOf는 정상 종료한 결과를 다시 분류할 때 쓴다(건너뜀·빈 결과·삼킨 확인 실패).
   */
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

  /** 동기 작업을 감싼다. 결과와 오류는 그대로 돌려준다. */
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
