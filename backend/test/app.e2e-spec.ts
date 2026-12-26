import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AUTH_REFRESH_TOKEN_COOKIE } from '../src/auth/auth-cookie.util';
import { resetIntegrationDatabase } from './integration/helpers/database';
import { createE2eTestApp } from './integration/helpers/test-app';
import {
  ProcessMetricsService,
  processStartTimeSeconds,
} from '../src/monitoring/process-metrics.service';
import { getHeapStatistics } from 'node:v8';
import { METRIC_LABEL_VALUE_PATTERN } from '../src/monitoring/metric-labels';
import {
  BACKGROUND_TASK_OUTCOMES,
  BACKGROUND_TASKS,
} from '../src/monitoring/background-task-metrics';
import {
  TMDB_REQUEST_KINDS,
  TMDB_REQUEST_OUTCOMES,
} from '../src/integrations/tmdb/tmdb-request';

describe('실제 AppModule HTTP e2e', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeAll(async () => {
    app = await createE2eTestApp();
    dataSource = app.get(DataSource);
    await resetIntegrationDatabase(dataSource);
  });

  afterAll(async () => {
    if (!app) return;

    try {
      await resetIntegrationDatabase(dataSource);
    } finally {
      await app.close();
    }
  });

  it('실제 public route를 /api prefix와 CORS 설정으로 제공해야 한다', async () => {
    await request(app.getHttpServer()).get('/').expect(404);

    const response = await request(app.getHttpServer())
      .get('/api')
      .set('Origin', 'http://e2e.filmott.local')
      .expect(200);

    expect(response.text).toBe('Hello World!');
    expect(response.headers['access-control-allow-origin']).toBe(
      'http://e2e.filmott.local',
    );
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('전역 ValidationPipe가 허용되지 않은 body 필드를 거부해야 한다', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({
        email: 'e2e@filmott.local',
        password: 'password123',
        extra: 'blocked',
      })
      .expect(400);

    expect(response.body.message).toContain('property extra should not exist');
  });

  it('실제 JWT guard가 인증 없는 protected route를 거부해야 한다', async () => {
    await request(app.getHttpServer()).get('/api/users/me').expect(401);
  });

  it('내부 endpoint가 실제 앱 프로세스의 메모리와 고정된 이름의 지표만 Prometheus 형식으로 제공해야 한다', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/internal/metrics?user=private-query')
      .set('Cookie', 'secret=private-cookie')
      .expect(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.headers['content-type']).toContain('version=0.0.4');
    expect(response.headers['cache-control']).toBe('no-store');
    const samples = response.text
      .split('\n')
      .filter((line: string) => line && !line.startsWith('#'));
    const values = Object.fromEntries(
      samples.map((line: string) => line.split(' ')),
    ) as Record<string, string>;
    // 요청 전에도 메모리·cache gauge와 0으로 초기화된 채팅 지표(stage·outcome 포함)가 모두 보인다.
    // 새 지표를 만들면 이 목록을 바꾼다. Alloy는 filmott_ 접두사로 이름을 허용하므로
    // 함께 확인할 것은 label 이름(le·stage·outcome·cache·task)뿐이다.
    expect(
      [
        ...new Set(Object.keys(values).map((key) => key.replace(/\{.*$/, ''))),
      ].sort(),
    ).toEqual([
      'filmott_background_task_runs_total',
      'filmott_background_tasks_running',
      'filmott_cache_bytes',
      'filmott_cache_entries',
      'filmott_chat_answer_first_output_timeouts_total',
      'filmott_chat_answer_first_text_seconds_bucket',
      'filmott_chat_answer_first_text_seconds_count',
      'filmott_chat_answer_first_text_seconds_sum',
      'filmott_chat_answer_retries_total',
      'filmott_chat_disconnect_drain_seconds_bucket',
      'filmott_chat_disconnect_drain_seconds_count',
      'filmott_chat_disconnect_drain_seconds_sum',
      'filmott_chat_disconnected_requests_in_flight',
      'filmott_chat_first_text_seconds_bucket',
      'filmott_chat_first_text_seconds_count',
      'filmott_chat_first_text_seconds_sum',
      'filmott_chat_request_duration_seconds_bucket',
      'filmott_chat_request_duration_seconds_count',
      'filmott_chat_request_duration_seconds_sum',
      'filmott_chat_requests_in_flight',
      'filmott_chat_stage_duration_seconds_bucket',
      'filmott_chat_stage_duration_seconds_count',
      'filmott_chat_stage_duration_seconds_sum',
      'filmott_http_responses_total',
      'filmott_node_heap_limit_bytes',
      'filmott_node_heap_used_bytes',
      'filmott_process_resident_memory_bytes',
      'filmott_process_start_time_seconds',
      'filmott_tmdb_requests_total',
    ]);
    // 재시작 뒤 첫 관측이 increase에서 빠지지 않도록 모든 stage·outcome series가 0으로 있어야 한다.
    expect(
      Object.entries(values)
        .filter(([key]) =>
          /^filmott_chat_(stage|request)_duration_seconds_count\{/.test(key),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ).toEqual(
      [
        'filmott_chat_request_duration_seconds_count{outcome="aborted"}',
        'filmott_chat_request_duration_seconds_count{outcome="completed"}',
        'filmott_chat_request_duration_seconds_count{outcome="failed"}',
        'filmott_chat_stage_duration_seconds_count{stage="answer"}',
        'filmott_chat_stage_duration_seconds_count{stage="context"}',
        'filmott_chat_stage_duration_seconds_count{stage="intent"}',
        'filmott_chat_stage_duration_seconds_count{stage="reference"}',
        'filmott_chat_stage_duration_seconds_count{stage="search"}',
      ].map((key) => [key, '0']),
    );
    // 지표 이름과 종류는 TYPE 줄로도 고정한다.
    expect(
      response.text
        .split('\n')
        .filter((line: string) => line.startsWith('# TYPE '))
        .sort(),
    ).toEqual([
      '# TYPE filmott_background_task_runs_total counter',
      '# TYPE filmott_background_tasks_running gauge',
      '# TYPE filmott_cache_bytes gauge',
      '# TYPE filmott_cache_entries gauge',
      '# TYPE filmott_chat_answer_first_output_timeouts_total counter',
      '# TYPE filmott_chat_answer_first_text_seconds histogram',
      '# TYPE filmott_chat_answer_retries_total counter',
      '# TYPE filmott_chat_disconnect_drain_seconds histogram',
      '# TYPE filmott_chat_disconnected_requests_in_flight gauge',
      '# TYPE filmott_chat_first_text_seconds histogram',
      '# TYPE filmott_chat_request_duration_seconds histogram',
      '# TYPE filmott_chat_requests_in_flight gauge',
      '# TYPE filmott_chat_stage_duration_seconds histogram',
      '# TYPE filmott_http_responses_total counter',
      '# TYPE filmott_node_heap_limit_bytes gauge',
      '# TYPE filmott_node_heap_used_bytes gauge',
      '# TYPE filmott_process_resident_memory_bytes gauge',
      '# TYPE filmott_process_start_time_seconds gauge',
      '# TYPE filmott_tmdb_requests_total counter',
    ]);
    // background 작업은 실행 전에도 작업마다 실행 중 수와 가능한 종료 상태가 모두 있어야 한다.
    expect(
      Object.keys(values)
        .filter((key) => key.startsWith('filmott_background_'))
        .sort(),
    ).toEqual(
      BACKGROUND_TASKS.flatMap((task) => [
        `filmott_background_tasks_running{task="${task}"}`,
        ...BACKGROUND_TASK_OUTCOMES[task].map(
          (outcome) =>
            `filmott_background_task_runs_total{task="${task}",outcome="${outcome}"}`,
        ),
      ]).sort(),
    );
    // HTTP 응답 수는 고정된 결과 class만 낸다. 앞선 테스트의 요청이 쌓이므로 값은 0 이상이다.
    expect(
      Object.keys(values)
        .filter((key) => key.startsWith('filmott_http_responses_total'))
        .sort(),
    ).toEqual(
      ['2xx', '3xx', '4xx', '5xx', 'aborted'].map(
        (outcome) => `filmott_http_responses_total{outcome="${outcome}"}`,
      ),
    );
    // TMDB 요청 수는 고정된 종류와 결과의 조합만 낸다.
    expect(
      Object.keys(values)
        .filter((key) => key.startsWith('filmott_tmdb_requests_total'))
        .sort(),
    ).toEqual(
      TMDB_REQUEST_KINDS.flatMap((task) =>
        TMDB_REQUEST_OUTCOMES.map(
          (outcome) =>
            `filmott_tmdb_requests_total{task="${task}",outcome="${outcome}"}`,
        ),
      ).sort(),
    );
    // cache gauge는 소유 모듈이 등록한 고정 이름만, 읽기에 성공한 값만 낸다.
    const cacheSeries = (name: string) =>
      Object.keys(values)
        .filter((key) => key.startsWith(`${name}{`))
        .sort();
    expect(cacheSeries('filmott_cache_entries')).toEqual(
      [
        'adult_blocked_ids',
        'anonymous_chat_ip',
        'content_missing_detail',
        'content_removed_detail',
        'person_credits',
        'person_detail',
        'related_content',
        'related_content_in_flight',
        'throttler',
      ].map((cache) => `filmott_cache_entries{cache="${cache}"}`),
    );
    expect(cacheSeries('filmott_cache_bytes')).toEqual([
      'filmott_cache_bytes{cache="person_credits"}',
      'filmott_cache_bytes{cache="person_detail"}',
    ]);
    for (const key of [
      ...cacheSeries('filmott_cache_entries'),
      ...cacheSeries('filmott_cache_bytes'),
    ]) {
      expect(Number.isInteger(Number(values[key]))).toBe(true);
      expect(Number(values[key])).toBeGreaterThanOrEqual(0);
    }
    // Alloy 허용 목록(filmott_ 접두사, le·stage·outcome·cache·task label)을 벗어나면 수집에서 빠진다.
    for (const name of Object.keys(values)) {
      expect(name).toMatch(/^filmott_[a-z_]+(\{[^}]*\})?$/);
      const labels = [...name.matchAll(/([a-z_]+)="/g)].map(
        (match) => match[1],
      );
      expect(
        labels.filter(
          (label) =>
            !['le', 'stage', 'outcome', 'cache', 'task'].includes(label),
        ),
      ).toEqual([]);
      // le 외 label 값은 [a-z0-9_] 32자 이하만 수집기를 통과한다.
      const invalidValues = [...name.matchAll(/([a-z_]+)="([^"]*)"/g)]
        .filter(([, label]) => label !== 'le')
        .map(([, , labelValue]) => labelValue)
        .filter((labelValue) => !METRIC_LABEL_VALUE_PATTERN.test(labelValue));
      expect(invalidValues).toEqual([]);
    }
    expect(Number(values.filmott_node_heap_limit_bytes)).toBe(
      getHeapStatistics().heap_size_limit,
    );
    expect(Number(values.filmott_node_heap_used_bytes)).toBeGreaterThan(0);
    expect(
      Number(values.filmott_process_resident_memory_bytes),
    ).toBeGreaterThan(0);
    // 재시작 관측용 시작 시각은 label 없이 이 프로세스의 시작 시각(초) 하나만 낸다.
    expect(
      Object.keys(values).filter((key) =>
        key.startsWith('filmott_process_start_time_seconds'),
      ),
    ).toEqual(['filmott_process_start_time_seconds']);
    expect(Number(values.filmott_process_start_time_seconds)).toBe(
      processStartTimeSeconds(),
    );
    expect(
      Number(values.filmott_process_start_time_seconds),
    ).toBeLessThanOrEqual(Date.now() / 1000);
    expect(response.text).not.toContain('private-');
    await request(app.getHttpServer()).get('/metrics').expect(404);
  });

  it('계측 실패는 503으로 구분하고 일반 API는 계속 응답해야 한다', async () => {
    const before = await request(app.getHttpServer())
      .get('/api/internal/metrics')
      .expect(200);
    const spy = jest
      .spyOn(app.get(ProcessMetricsService), 'metrics')
      .mockRejectedValueOnce(new Error('private-provider-error'));
    try {
      const response = await request(app.getHttpServer())
        .get('/api/internal/metrics')
        .expect(503);
      expect(response.text).not.toContain('private-provider-error');
      await request(app.getHttpServer())
        .get('/api/')
        .expect(200, 'Hello World!');
      const after = await request(app.getHttpServer())
        .get('/api/internal/metrics')
        .expect(200);
      // 실제 AppModule에서도 일반 응답은 세고 내부 metrics 응답(503 포함)은 세지 않는다.
      const count = (text: string, outcome: string) =>
        Number(
          new RegExp(
            `^filmott_http_responses_total\\{outcome="${outcome}"\\} (\\S+)$`,
            'm',
          ).exec(text)?.[1],
        );
      expect(count(after.text, '5xx')).toBe(count(before.text, '5xx'));
      expect(count(after.text, '2xx')).toBe(count(before.text, '2xx') + 1);
    } finally {
      spy.mockRestore();
    }
  });

  it('cookie parser가 refresh cookie를 컨트롤러에 전달해야 한다', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/refresh')
      .set('Cookie', `${AUTH_REFRESH_TOKEN_COOKIE}=not-found`)
      .send({})
      .expect(401);

    expect(response.body.message).toBe('유효하지 않은 리프레시 토큰입니다.');
  });
});
