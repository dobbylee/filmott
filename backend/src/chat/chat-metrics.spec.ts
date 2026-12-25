import { Logger } from '@nestjs/common';
import { CHAT_OUTCOMES, CHAT_STAGES, ChatMetrics } from './chat-metrics';
import { MetricsRegistry } from '../monitoring/metrics-registry';

describe('채팅 응답 시간 계측', () => {
  let now: number;
  let registry: MetricsRegistry;
  let metrics: ChatMetrics;
  const advance = (seconds: number) => {
    now += seconds * 1000;
  };
  const text = () => registry.registry.metrics();

  beforeEach(() => {
    now = 10_000;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    registry = new MetricsRegistry();
    metrics = new ChatMetrics(registry);
  });
  afterEach(() => jest.restoreAllMocks());

  it('관측 전에도 모든 stage·outcome series가 0으로 있어야 재시작 뒤 첫 관측이 increase에 잡힌다', async () => {
    const output = await text();
    for (const stage of CHAT_STAGES) {
      expect(output).toContain(
        `filmott_chat_stage_duration_seconds_count{stage="${stage}"} 0\n`,
      );
      expect(output).toContain(
        `filmott_chat_stage_duration_seconds_bucket{le="+Inf",stage="${stage}"} 0\n`,
      );
    }
    for (const outcome of CHAT_OUTCOMES) {
      expect(output).toContain(
        `filmott_chat_request_duration_seconds_count{outcome="${outcome}"} 0\n`,
      );
    }
    expect([...CHAT_STAGES, ...CHAT_OUTCOMES]).toEqual([
      'context',
      'intent',
      'reference',
      'search',
      'answer',
      'completed',
      'failed',
      'aborted',
    ]);
  });

  it('단계 시간은 단계 시작부터, 첫 글자와 완료 시간은 요청 시작부터 재야 한다', async () => {
    const timer = metrics.startRequest();
    advance(0.4);
    const endIntent = timer.startStage('intent');
    advance(1.5);
    endIntent();
    advance(3);
    timer.markText();
    advance(2);
    timer.finish('completed');

    const output = await text();
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_sum{stage="intent"} 1.5\n',
    );
    // 경계값 양쪽: 1.5초는 1초 bucket에는 없고 2초 bucket에는 있어야 한다.
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_bucket{le="1",stage="intent"} 0\n',
    );
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_bucket{le="2",stage="intent"} 1\n',
    );
    expect(output).toContain('filmott_chat_first_text_seconds_sum 4.9\n');
    expect(output).toContain(
      'filmott_chat_request_duration_seconds_sum{outcome="completed"} 6.9\n',
    );
  });

  it('연결이 끊긴 요청은 처리가 끝날 때까지 한 번만 세고 끊긴 뒤 처리 시간을 남겨야 한다', async () => {
    const timer = metrics.startRequest();
    advance(1);
    timer.markDisconnected();
    timer.markDisconnected();
    expect(await text()).toContain(
      'filmott_chat_disconnected_requests_in_flight 1\n',
    );
    advance(2.5);
    timer.finish('aborted');
    // 끝난 뒤 닫힌 연결은 세지 않는다.
    timer.markDisconnected();
    const finished = metrics.startRequest();
    finished.finish('completed');
    finished.markDisconnected();

    const output = await text();
    expect(output).toContain(
      'filmott_chat_disconnected_requests_in_flight 0\n',
    );
    expect(output).toContain('filmott_chat_disconnect_drain_seconds_sum 2.5\n');
    expect(output).toContain('filmott_chat_disconnect_drain_seconds_count 1\n');
    expect(output).toContain(
      'filmott_chat_disconnect_drain_seconds_bucket{le="2"} 0\n',
    );
    expect(output).toContain(
      'filmott_chat_disconnect_drain_seconds_bucket{le="5"} 1\n',
    );
  });

  it('답변 첫 글자는 화면에 남은 답변을 만든 호출의 시작부터 재야 한다', async () => {
    const timer = metrics.startRequest();
    advance(2);
    const endAnswer = timer.startStage('answer');
    timer.startAnswerAttempt();
    advance(1);
    timer.markText(); // 3초: 1차 답변 본문, 뒤에 지워진다.
    advance(1);
    timer.resetText();
    advance(1);
    timer.startAnswerAttempt(); // 5초: 재생성 시작
    advance(4);
    timer.markText(); // 9초: 최종 답변 첫 본문
    advance(0.5);
    timer.markText();
    advance(0.5);
    endAnswer();
    timer.finish('completed');

    const output = await text();
    expect(output).toContain('filmott_chat_first_text_seconds_sum 9\n');
    expect(output).toContain('filmott_chat_first_text_seconds_count 1\n');
    expect(output).toContain('filmott_chat_answer_first_text_seconds_sum 4\n');
    expect(output).toContain(
      'filmott_chat_answer_first_text_seconds_count 1\n',
    );
    expect(output).toContain('filmott_chat_answer_retries_total 1\n');
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_sum{stage="answer"} 8\n',
    );
  });

  it('출력 시작이 늦어 끊은 호출은 재생성과 별도로 세야 한다', async () => {
    const timer = metrics.startRequest();
    timer.startAnswerAttempt();
    timer.markAnswerTimeout();
    timer.startAnswerAttempt();
    timer.finish('completed');
    timer.markAnswerTimeout(); // 요청이 끝난 뒤에는 세지 않는다.

    const output = await text();
    expect(output).toContain(
      'filmott_chat_answer_first_output_timeouts_total 1\n',
    );
    expect(output).toContain('filmott_chat_answer_retries_total 1\n');
  });

  it('한 답변의 본문이 여러 조각으로 나가면 처음 조각을 기준으로 해야 한다', async () => {
    const timer = metrics.startRequest();
    timer.startAnswerAttempt();
    advance(1.2);
    timer.markText();
    advance(1);
    timer.markText();
    timer.finish('completed');

    const output = await text();
    expect(output).toContain('filmott_chat_first_text_seconds_sum 1.2\n');
    expect(output).toContain(
      'filmott_chat_answer_first_text_seconds_sum 1.2\n',
    );
  });

  it.each(['failed', 'aborted'] as const)(
    '%s로 끝난 요청은 본문을 보냈어도 첫 글자 시간을 남기지 않아야 한다',
    async (outcome) => {
      const timer = metrics.startRequest();
      timer.startAnswerAttempt();
      advance(3);
      timer.markText();
      advance(1);
      timer.finish(outcome);

      const output = await text();
      expect(output).toContain('filmott_chat_first_text_seconds_count 0\n');
      expect(output).toContain(
        'filmott_chat_answer_first_text_seconds_count 0\n',
      );
      expect(output).toContain(
        `filmott_chat_request_duration_seconds_sum{outcome="${outcome}"} 4\n`,
      );
    },
  );

  it('완료됐어도 마지막 본문이 지워졌으면 첫 글자 시간을 남기지 않아야 한다', async () => {
    const timer = metrics.startRequest();
    timer.startAnswerAttempt();
    timer.markText();
    timer.resetText();
    timer.finish('completed');

    const output = await text();
    expect(output).toContain('filmott_chat_first_text_seconds_count 0\n');
    expect(output).toContain(
      'filmott_chat_request_duration_seconds_count{outcome="completed"} 1\n',
    );
  });

  it('답변 호출 전에 보낸 본문은 답변 첫 글자로 기록하지 않아야 한다', async () => {
    const timer = metrics.startRequest();
    advance(1);
    timer.markText();
    timer.finish('completed');

    const output = await text();
    expect(output).toContain('filmott_chat_first_text_seconds_count 1\n');
    expect(output).toContain(
      'filmott_chat_answer_first_text_seconds_count 0\n',
    );
  });

  it('DB 단계처럼 짧은 시간도 구분할 수 있어야 한다', async () => {
    const timer = metrics.startRequest();
    const endContext = timer.startStage('context');
    advance(0.07);
    endContext();
    timer.finish('completed');

    const output = await text();
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_bucket{le="0.05",stage="context"} 0\n',
    );
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_bucket{le="0.1",stage="context"} 1\n',
    );
  });

  it('요청이 끝난 뒤의 단계 종료와 재생성은 기록하지 않아야 한다', async () => {
    const timer = metrics.startRequest();
    const endSearch = timer.startStage('search');
    timer.finish('aborted');
    endSearch();
    timer.startAnswerAttempt();
    timer.startAnswerAttempt();

    const output = await text();
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_count{stage="search"} 0\n',
    );
    expect(output).toContain('filmott_chat_answer_retries_total 0\n');
  });

  it('지표 기록이 실패해도 예외를 밖으로 던지지 않아야 한다', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    jest.spyOn(performance, 'now').mockReturnValue(Number.NaN);
    const timer = metrics.startRequest();

    expect(() => {
      timer.startStage('intent')();
      timer.startAnswerAttempt();
      timer.markText();
      timer.finish('completed');
    }).not.toThrow();
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '채팅 지표 기록 실패 (stage): TypeError',
      '채팅 지표 기록 실패 (request): TypeError',
      '채팅 지표 기록 실패 (first_text): TypeError',
    ]);
  });

  it('첫 글자와 종료, 단계 종료는 여러 번 불러도 한 번만 기록해야 한다', async () => {
    const timer = metrics.startRequest();
    const endSearch = timer.startStage('search');
    advance(1);
    endSearch();
    endSearch();
    timer.markText();
    timer.markText();
    timer.finish('completed');
    timer.finish('failed');
    timer.resetText();
    timer.markText();

    const output = await text();
    expect(output).toContain(
      'filmott_chat_stage_duration_seconds_count{stage="search"} 1\n',
    );
    expect(output).toContain('filmott_chat_first_text_seconds_count 1\n');
    expect(output).toContain(
      'filmott_chat_request_duration_seconds_count{outcome="completed"} 1\n',
    );
    expect(output).toContain(
      'filmott_chat_request_duration_seconds_count{outcome="failed"} 0\n',
    );
    expect(output).toContain('filmott_chat_requests_in_flight 0\n');
  });

  it('처리 중인 요청 수는 요청마다 따로 늘고 줄어야 한다', async () => {
    const first = metrics.startRequest();
    const second = metrics.startRequest();
    expect(await text()).toContain('filmott_chat_requests_in_flight 2\n');
    first.finish('aborted');
    first.finish('aborted');
    expect(await text()).toContain('filmott_chat_requests_in_flight 1\n');
    second.finish('completed');
    expect(await text()).toContain('filmott_chat_requests_in_flight 0\n');
  });

  it('지표 이름은 filmott_ 접두사, label은 고정된 이름만 써야 한다', async () => {
    const timer = metrics.startRequest();
    timer.startStage('context')();
    timer.startAnswerAttempt();
    timer.markText();
    timer.startAnswerAttempt();
    timer.finish('completed');

    const samples = (await text())
      .split('\n')
      .filter((line) => line && !line.startsWith('#'));
    for (const sample of samples) {
      expect(sample).toMatch(/^filmott_chat_[a-z_]+(\{[^}]*\})? /);
      const labels = [...sample.matchAll(/([a-z_]+)="/g)].map((m) => m[1]);
      expect(labels.every((l) => ['le', 'stage', 'outcome'].includes(l))).toBe(
        true,
      );
    }
  });
});
