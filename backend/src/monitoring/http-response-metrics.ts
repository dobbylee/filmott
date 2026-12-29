import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Counter } from '@prometheus-io/client';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { MetricsRegistry } from './metrics-registry';

/**
 * label 값은 이 목록만 쓴다. aborted는 요청 취소나 Nginx proxy_read_timeout으로 응답 도중 연결이 닫힌 경우다.
 * 채팅 SSE는 시작할 때 200이 정해지므로 stream 도중의 실패도 2xx다. 채팅 지표의 outcome으로 본다.
 */
export const HTTP_RESPONSE_OUTCOMES = [
  '2xx',
  '3xx',
  '4xx',
  '5xx',
  'aborted',
] as const;
export type HttpResponseOutcome = (typeof HTTP_RESPONSE_OUTCOMES)[number];

export function httpResponseOutcome(statusCode: number): HttpResponseOutcome {
  if (statusCode >= 500) return '5xx';
  if (statusCode >= 400) return '4xx';
  if (statusCode >= 300) return '3xx';
  return '2xx';
}

// 30초마다 오는 내부 scrape. Express 라우팅처럼 대소문자와 끝의 /를 무시한다.
const INTERNAL_METRICS_URL = /^\/api\/internal\/metrics\/?(\?|$)/i;

/**
 * HTTP server의 request 이벤트에서 세므로 라우팅 전에 끝나는 응답(CORS preflight, body parser의
 * 400/413, prefix 밖 404)도 포함한다.
 */
@Injectable()
export class HttpResponseMetrics implements OnApplicationBootstrap {
  private readonly logger = new Logger(HttpResponseMetrics.name);
  private readonly responses: Counter<'outcome'>;

  constructor(
    metricsRegistry: MetricsRegistry,
    private readonly adapterHost: HttpAdapterHost,
  ) {
    this.responses = new Counter({
      name: 'filmott_http_responses_total',
      help: 'HTTP responses handled by the backend process, by status class. aborted: the connection closed before the response finished. Responses made by the proxy or edge, requests Node rejects before the request event, and the internal metrics endpoint are not counted.',
      labelNames: ['outcome'],
      registers: [metricsRegistry.registry],
    });
    // 재시작·slot 전환 뒤 첫 응답이 increase에서 빠지지 않도록 모든 결과를 0으로 만든다.
    for (const outcome of HTTP_RESPONSE_OUTCOMES) {
      this.responses.inc({ outcome }, 0);
    }
  }

  // listen 전에 한 번 건다. server는 앱과 함께 사라지므로 따로 떼지 않는다.
  onApplicationBootstrap(): void {
    // HTTP 없이 만든 application context에는 adapter가 없다.
    const server = this.adapterHost.httpAdapter?.getHttpServer() as
      | Server
      | undefined;
    server?.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (!INTERNAL_METRICS_URL.test(req.url ?? '')) this.track(res);
    });
  }

  /** 응답 하나를 끝날 때 한 번 센다. Node는 정상 응답에서 finish를 close보다 먼저 낸다. */
  private track(res: ServerResponse): void {
    let counted = false;
    const count = (outcome: HttpResponseOutcome) => {
      if (counted) return;
      counted = true;
      try {
        this.responses.inc({ outcome });
      } catch (error) {
        // 이벤트 listener의 예외는 프로세스를 죽일 수 있으므로 삼킨다.
        this.logger.warn(
          `HTTP 응답 지표 기록 실패: ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    };
    res.once('finish', () => count(httpResponseOutcome(res.statusCode)));
    res.once('close', () => count('aborted'));
  }
}
