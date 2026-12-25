import { Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge, Histogram } from '@prometheus-io/client';
import { MetricsRegistry } from '../monitoring/metrics-registry';

// context: 사용자 정보·metadata 확인, intent: 의도 분석 AI 호출,
// reference: 참조 작품 임베딩(DB·TMDB·임베딩 호출, 참조 작품이 있을 때만),
// search: 질의 임베딩과 후보 DB 검색, answer: 답변 AI 호출(재생성 포함).
// 첫 글자 지표는 사용자가 최종 답변의 첫 글자를 보기까지의 시간이다. reset으로 지워진 본문은 세지 않는다.
export const CHAT_STAGES = [
  'context',
  'intent',
  'reference',
  'search',
  'answer',
] as const;
export type ChatStage = (typeof CHAT_STAGES)[number];
export const CHAT_OUTCOMES = ['completed', 'failed', 'aborted'] as const;
export type ChatOutcome = (typeof CHAT_OUTCOMES)[number];

// DB 단계(수십 ms)부터 운영 측정값(첫 글자 약 7초, 완료 약 8초)까지 구분한다.
const DURATION_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2, 3, 4, 5, 6, 8, 10, 15, 30, 60,
];

// 연결이 끊긴 뒤 처리가 멈추기까지. 대부분 즉시 멈추고, 늦으면 AI·DB 호출 하나 길이다.
const DISCONNECT_DRAIN_BUCKETS = [0.1, 0.5, 1, 2, 5, 10, 30, 60];

const elapsedSeconds = (startedAt: number) =>
  (performance.now() - startedAt) / 1000;

export interface ChatRequestTimer {
  /** 단계를 시작한다. 단계가 정상적으로 끝났을 때만 반환된 함수를 부른다. */
  startStage(stage: ChatStage): () => void;
  /** 답변 AI 호출 시작. 두 번째 호출부터는 재생성으로 센다. */
  startAnswerAttempt(): void;
  /** 답변 AI 호출이 제때 출력을 시작하지 않아 끊었다. 이어지는 재생성은 따로 센다. */
  markAnswerTimeout(): void;
  /** 사용자에게 본문 조각을 보냈다. 화면에 남은 답변의 첫 조각 시각만 기억한다. */
  markText(): void;
  /** 보낸 본문을 화면에서 지웠다(reset). 첫 글자는 다음 본문부터 다시 잰다. */
  resetText(): void;
  /**
   * 사용자 연결이 끊겼다. 처리가 끝나기 전 처음 한 번만 센다.
   * 끊긴 뒤에도 처리 중인 요청 수와, 끊긴 뒤 처리가 끝나기까지의 시간을 남긴다.
   */
  markDisconnected(): void;
  /**
   * 요청 종료. 처음 한 번만 기록한다. 첫 글자 시간은 완료된 요청에서만,
   * 끝까지 화면에 남은 답변의 첫 조각 기준으로 한 번 기록한다.
   */
  finish(outcome: ChatOutcome): void;
}

/**
 * 채팅 요청의 단계별 시간과 종료 상태를 기록한다.
 * 계측 실패가 채팅 응답을 깨뜨리지 않도록 모든 기록은 예외를 삼키고 경고만 남긴다.
 */
@Injectable()
export class ChatMetrics {
  private readonly logger = new Logger(ChatMetrics.name);
  private readonly stageDuration: Histogram<'stage'>;
  private readonly firstText: Histogram;
  private readonly answerFirstText: Histogram;
  private readonly requestDuration: Histogram<'outcome'>;
  private readonly inFlight: Gauge;
  private readonly answerRetries: Counter;
  private readonly answerFirstOutputTimeouts: Counter;
  private readonly disconnectedInFlight: Gauge;
  private readonly disconnectDrain: Histogram;

  constructor(metricsRegistry: MetricsRegistry) {
    const registers = [metricsRegistry.registry];
    this.stageDuration = new Histogram({
      name: 'filmott_chat_stage_duration_seconds',
      help: 'Duration of each completed chat stage in seconds.',
      labelNames: ['stage'],
      buckets: DURATION_BUCKETS,
      registers,
    });
    this.firstText = new Histogram({
      name: 'filmott_chat_first_text_seconds',
      help: 'Seconds from chat request start to the first text of the final answer, completed requests only.',
      buckets: DURATION_BUCKETS,
      registers,
    });
    this.answerFirstText = new Histogram({
      name: 'filmott_chat_answer_first_text_seconds',
      help: 'Seconds from the answer AI call that produced the final answer to its first text, completed requests only.',
      buckets: DURATION_BUCKETS,
      registers,
    });
    this.requestDuration = new Histogram({
      name: 'filmott_chat_request_duration_seconds',
      help: 'Seconds from chat request start to its end, by outcome.',
      labelNames: ['outcome'],
      buckets: DURATION_BUCKETS,
      registers,
    });
    this.inFlight = new Gauge({
      name: 'filmott_chat_requests_in_flight',
      help: 'Chat requests currently being processed.',
      registers,
    });
    this.answerRetries = new Counter({
      name: 'filmott_chat_answer_retries_total',
      help: 'Chat answers regenerated after an invalid structured response or a first output timeout.',
      registers,
    });
    this.answerFirstOutputTimeouts = new Counter({
      name: 'filmott_chat_answer_first_output_timeouts_total',
      help: 'Chat answer AI calls aborted because no output started in time.',
      registers,
    });
    this.disconnectedInFlight = new Gauge({
      name: 'filmott_chat_disconnected_requests_in_flight',
      help: 'Chat requests still being processed after the client disconnected.',
      registers,
    });
    this.disconnectDrain = new Histogram({
      name: 'filmott_chat_disconnect_drain_seconds',
      help: 'Seconds from client disconnect to the end of chat processing.',
      buckets: DISCONNECT_DRAIN_BUCKETS,
      registers,
    });
    // label series는 첫 관측 때 생기므로, 재시작 뒤 첫 실패·중단이 increase에서 빠지지 않게
    // 시작할 때 모든 label 값을 0으로 만들어 둔다.
    for (const stage of CHAT_STAGES) this.stageDuration.zero({ stage });
    for (const outcome of CHAT_OUTCOMES) this.requestDuration.zero({ outcome });
  }

  startRequest(): ChatRequestTimer {
    const startedAt = performance.now();
    let answerAttempts = 0;
    let attemptStartedAt: number | null = null;
    // 화면에 남아 있는 답변의 첫 조각. reset되면 비우고 다음 조각에서 다시 잰다.
    let visibleText: { at: number; attemptStartedAt: number | null } | null =
      null;
    let finished = false;
    let inFlightCounted = false;
    let disconnectedAt: number | null = null;
    let disconnectedCounted = false;
    this.safely('in_flight', () => {
      this.inFlight.inc();
      inFlightCounted = true;
    });

    return {
      startStage: (stage) => {
        const stageStartedAt = performance.now();
        let recorded = false;
        return () => {
          if (recorded || finished) return;
          recorded = true;
          this.safely('stage', () =>
            this.stageDuration.observe(
              { stage },
              elapsedSeconds(stageStartedAt),
            ),
          );
        };
      },
      startAnswerAttempt: () => {
        if (finished) return;
        attemptStartedAt = performance.now();
        answerAttempts += 1;
        if (answerAttempts > 1) {
          this.safely('answer_retry', () => this.answerRetries.inc());
        }
      },
      markAnswerTimeout: () => {
        if (finished) return;
        this.safely('answer_timeout', () =>
          this.answerFirstOutputTimeouts.inc(),
        );
      },
      markText: () => {
        if (finished || visibleText) return;
        visibleText = { at: performance.now(), attemptStartedAt };
      },
      resetText: () => {
        if (finished) return;
        visibleText = null;
      },
      markDisconnected: () => {
        if (finished || disconnectedAt !== null) return;
        disconnectedAt = performance.now();
        this.safely('disconnected', () => {
          this.disconnectedInFlight.inc();
          disconnectedCounted = true;
        });
      },
      finish: (outcome) => {
        if (finished) return;
        finished = true;
        const endedAt = performance.now();
        if (inFlightCounted)
          this.safely('in_flight', () => this.inFlight.dec());
        if (disconnectedAt !== null) {
          const drainSeconds = (endedAt - disconnectedAt) / 1000;
          if (disconnectedCounted)
            this.safely('disconnected', () => this.disconnectedInFlight.dec());
          this.safely('disconnected', () =>
            this.disconnectDrain.observe(drainSeconds),
          );
        }
        this.safely('request', () =>
          this.requestDuration.observe(
            { outcome },
            (endedAt - startedAt) / 1000,
          ),
        );
        const text = visibleText;
        if (outcome !== 'completed' || !text) return;
        this.safely('first_text', () => {
          this.firstText.observe((text.at - startedAt) / 1000);
          if (text.attemptStartedAt !== null) {
            this.answerFirstText.observe(
              (text.at - text.attemptStartedAt) / 1000,
            );
          }
        });
      },
    };
  }

  private safely(metric: string, record: () => void): void {
    try {
      record();
    } catch (error) {
      // 사용자 입력이 섞이지 않도록 지표 종류와 오류 이름만 남긴다.
      this.logger.warn(
        `채팅 지표 기록 실패 (${metric}): ${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }
}
