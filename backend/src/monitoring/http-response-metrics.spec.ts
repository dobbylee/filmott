import {
  Body,
  Controller,
  Get,
  Post,
  HttpCode,
  type INestApplication,
  InternalServerErrorException,
  NotFoundException,
  Redirect,
  Res,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Counter } from '@prometheus-io/client';
import type { Response } from 'express';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import request from 'supertest';
import {
  HTTP_RESPONSE_OUTCOMES,
  httpResponseOutcome,
} from './http-response-metrics';
import { METRIC_LABEL_VALUE_PATTERN } from './metric-labels';
import { MetricsRegistry } from './metrics-registry';
import { MonitoringModule } from './monitoring.module';

// 끝나지 않은 요청을 다루는 handler가 시작됐음을 알리고, 테스트가 정한 때에 끝나게 한다.
let releaseSlow: (() => void) | undefined;
let slowStarted: (() => void) | undefined;

@Controller('probe')
class ProbeController {
  @Get('ok')
  ok() {
    return 'ok';
  }

  @Get('created')
  @HttpCode(201)
  created() {
    return 'created';
  }

  @Get('redirect')
  @Redirect('/api/probe/ok', 302)
  redirect() {
    return undefined;
  }

  @Get('missing')
  missing() {
    throw new NotFoundException('private-missing-id');
  }

  @Get('fail')
  fail() {
    throw new InternalServerErrorException('private-error-message');
  }

  @Get('crash')
  crash() {
    throw new Error('private-unexpected');
  }

  @Post('echo')
  echo(@Body() body: unknown) {
    return body;
  }

  @Get('slow')
  async slow() {
    slowStarted?.();
    await new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    return 'late';
  }

  // 채팅처럼 200을 먼저 보내고 열어 두며, 연결이 닫히면 handler도 응답을 끝내려 한다.
  @Get('stream')
  stream(@Res() res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.flushHeaders();
    res.on('close', () => res.end());
    res.write('data: first\n\n');
    releaseSlow = () => res.end('data: last\n\n');
  }
}

const responseCounts = async (app: INestApplication) =>
  Object.fromEntries(
    (await app.get(MetricsRegistry).registry.metrics())
      .split('\n')
      .filter((line) => line.startsWith('filmott_http_responses_total{'))
      .map((line) => {
        const index = line.lastIndexOf(' ');
        return [line.slice(0, index), Number(line.slice(index + 1))];
      }),
  ) as Record<string, number>;
const key = (outcome: string) =>
  `filmott_http_responses_total{outcome="${outcome}"}`;

const expectedCounts = (
  counts: Partial<Record<(typeof HTTP_RESPONSE_OUTCOMES)[number], number>>,
) => ({
  [key('2xx')]: 0,
  [key('3xx')]: 0,
  [key('4xx')]: 0,
  [key('5xx')]: 0,
  [key('aborted')]: 0,
  ...Object.fromEntries(
    Object.entries(counts).map(([outcome, count]) => [key(outcome), count]),
  ),
});
// 연결 종료는 비동기로 전달되므로 합계가 찰 때까지 기다린다. 값은 테스트 본문에서 검사한다.
const waitForCount = async (app: INestApplication, total = 1) => {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const counts = Object.values(await responseCounts(app));
    if (counts.reduce((sum, count) => sum + count, 0) >= total) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const portOf = (app: INestApplication) =>
  (app.getHttpServer().address() as AddressInfo).port;
/** 원문을 그대로 보내고 서버가 연결을 닫을 때까지 받은 응답을 돌려준다. */
const exchange = (port: number, raw: string) =>
  new Promise<string>((resolve) => {
    let received = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(raw));
    socket.on('data', (chunk) => (received += chunk.toString()));
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(received));
  });

describe('HTTP 응답 결과 계측', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [MonitoringModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.enableCors({ origin: 'http://e2e.filmott.local', credentials: true });
    // 열지 않은 server를 supertest에 넘기면 macOS에서 다른 프로세스의 포트로 접속할 수 있다.
    await app.listen(0, '127.0.0.1');
  });
  afterEach(async () => {
    releaseSlow?.();
    releaseSlow = undefined;
    slowStarted = undefined;
    await app.close();
  });

  it('요청 전에도 고정된 결과 class 다섯 개가 모두 0으로 있어야 한다', async () => {
    expect(await responseCounts(app)).toEqual(
      Object.fromEntries(
        ['2xx', '3xx', '4xx', '5xx', 'aborted'].map((outcome) => [
          key(outcome),
          0,
        ]),
      ),
    );
    for (const outcome of HTTP_RESPONSE_OUTCOMES) {
      expect(outcome).toMatch(METRIC_LABEL_VALUE_PATTERN);
    }
  });

  it('끝난 응답을 상태 class별로 한 번씩 세고 경로·메시지는 남기지 않아야 한다', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/probe/ok?user=private-query').expect(200);
    await request(server).get('/api/probe/created').expect(201);
    await request(server).get('/api/probe/redirect').expect(302);
    await request(server).get('/api/probe/missing').expect(404);
    // 등록되지 않은 경로의 404도 backend가 만든 응답이므로 센다.
    await request(server).get('/api/probe/private-unknown-123').expect(404);
    await request(server).get('/api/probe/fail').expect(500);
    await request(server).get('/api/probe/crash').expect(500);

    expect(await responseCounts(app)).toEqual(
      expectedCounts({ '2xx': 2, '3xx': 1, '4xx': 2, '5xx': 2 }),
    );
    expect(await app.get(MetricsRegistry).registry.metrics()).not.toContain(
      'private',
    );
  });

  it('라우팅 전에 끝나는 응답(CORS preflight, body parser 오류, prefix 밖 경로)도 세야 한다', async () => {
    const server = app.getHttpServer();
    await request(server)
      .options('/api/probe/echo')
      .set('Origin', 'http://e2e.filmott.local')
      .set('Access-Control-Request-Method', 'POST')
      .expect(204);
    await request(server)
      .post('/api/probe/echo')
      .set('Content-Type', 'application/json')
      .send('{private-broken')
      .expect(400);
    await request(server)
      .post('/api/probe/echo')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ value: 'x'.repeat(200_000) }))
      .expect(413);
    await request(server).get('/private-outside-prefix').expect(404);
    expect(await responseCounts(app)).toEqual(
      expectedCounts({ '2xx': 1, '4xx': 3 }),
    );
  });

  it('내부 metrics scrape는 대소문자·끝 / 변형까지 세지 않아야 한다', async () => {
    const server = app.getHttpServer();
    await request(server).get('/api/internal/metrics').expect(200);
    await request(server).get('/api/internal/metrics?x=1').expect(200);
    await request(server).get('/api/Internal/Metrics/').expect(200);
    expect(Object.values(await responseCounts(app))).toEqual([0, 0, 0, 0, 0]);
    // 비슷하지만 다른 경로는 센다.
    await request(server).get('/api/internal/metrics-other').expect(404);
    expect((await responseCounts(app))[key('4xx')]).toBe(1);
  });

  it('본문 없는 HEAD 응답도 한 번만 세야 한다', async () => {
    await request(app.getHttpServer()).head('/api/probe/ok').expect(200);
    expect(await responseCounts(app)).toEqual(expectedCounts({ '2xx': 1 }));
  });

  it('응답을 끝내기 전에 연결이 닫히면 aborted로 한 번만 세야 한다', async () => {
    const port = portOf(app);
    const started = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const client = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/probe/slow',
    });
    client.on('error', () => undefined);
    client.end();
    await started;
    expect(await responseCounts(app)).toEqual(expectedCounts({}));
    client.destroy();
    await waitForCount(app);
    // 연결이 닫힌 뒤 handler가 끝나도 다시 세지 않는다.
    releaseSlow?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await responseCounts(app)).toEqual(expectedCounts({ aborted: 1 }));
  });

  it('열린 SSE는 끝날 때 세고, 끝까지 보내면 2xx, 도중에 끊기면 aborted여야 한다', async () => {
    const port = portOf(app);
    const open = () =>
      new Promise<IncomingMessage>((resolve, reject) => {
        const client = httpRequest({
          host: '127.0.0.1',
          port,
          path: '/api/probe/stream',
        });
        client.on('error', reject);
        client.on('response', (res) => res.once('data', () => resolve(res)));
        client.end();
      });

    const completed = await open();
    expect(completed.statusCode).toBe(200);
    expect(await responseCounts(app)).toEqual(expectedCounts({}));
    completed.resume();
    const ended = new Promise((resolve) => completed.once('end', resolve));
    releaseSlow?.();
    await ended;
    await waitForCount(app);
    expect(await responseCounts(app)).toEqual(expectedCounts({ '2xx': 1 }));

    const dropped = await open();
    dropped.on('error', () => undefined);
    dropped.destroy();
    await waitForCount(app, 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await responseCounts(app)).toEqual(
      expectedCounts({ '2xx': 1, aborted: 1 }),
    );
  });

  it('같은 연결로 이어진 요청도 요청마다 한 번씩 세야 한다', async () => {
    const port = portOf(app);
    const get = (connection: string) =>
      `GET /api/probe/ok HTTP/1.1\r\nHost: e2e\r\nConnection: ${connection}\r\n\r\n`;
    await exchange(port, get('keep-alive') + get('keep-alive') + get('close'));
    await waitForCount(app, 3);
    expect(await responseCounts(app)).toEqual(expectedCounts({ '2xx': 3 }));
  });

  it('Node가 request 이벤트 없이 거절한 응답은 세지 못한다', async () => {
    const port = portOf(app);
    expect(await exchange(port, 'private-broken\r\n\r\n')).toContain(' 400 ');
    expect(
      await exchange(
        port,
        `GET /api/probe/ok HTTP/1.1\r\nHost: e2e\r\nX-Large: ${'x'.repeat(20_000)}\r\n\r\n`,
      ),
    ).toContain(' 431 ');
    expect(await responseCounts(app)).toEqual(expectedCounts({}));
  });

  it('계측 기록이 실패해도 응답은 그대로 나가야 한다', async () => {
    const counter = app
      .get(MetricsRegistry)
      .registry.getSingleMetric('filmott_http_responses_total') as Counter;
    const inc = jest.spyOn(counter, 'inc').mockImplementation(() => {
      throw new Error('private-registry');
    });
    const server = app.getHttpServer();
    await request(server).get('/api/probe/ok').expect(200, 'ok');
    await request(server).get('/api/probe/missing').expect(404);
    expect(inc).toHaveBeenCalledTimes(2);
    inc.mockRestore();
  });
});

describe('HTTP 상태 class 분류', () => {
  it('상태 코드를 경계 양쪽에서 올바른 class로 나눠야 한다', () => {
    expect(
      [200, 204, 299, 300, 304, 399, 400, 429, 499, 500, 502, 599].map(
        httpResponseOutcome,
      ),
    ).toEqual([
      '2xx',
      '2xx',
      '2xx',
      '3xx',
      '3xx',
      '3xx',
      '4xx',
      '4xx',
      '4xx',
      '5xx',
      '5xx',
      '5xx',
    ]);
  });
});
