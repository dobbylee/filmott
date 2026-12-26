import { Injectable, Logger } from '@nestjs/common';
import { Counter } from '@prometheus-io/client';
import { TmdbService } from '../integrations/tmdb/tmdb.service';
import {
  TMDB_REQUEST_KINDS,
  TMDB_REQUEST_OUTCOMES,
} from '../integrations/tmdb/tmdb-request';
import { MetricsRegistry } from './metrics-registry';

/**
 * TMDB로 실제로 보낸 HTTP 요청 수. 재시도도 한 건씩 센다.
 * label 값은 tmdb-request.ts의 고정 목록만 쓰고 작품·인물 id나 검색어는 넣지 않는다.
 * 요청 종류는 수집기가 허용하는 label 이름 중 task에 담는다.
 */
@Injectable()
export class TmdbRequestMetrics {
  private readonly logger = new Logger(TmdbRequestMetrics.name);

  constructor(metricsRegistry: MetricsRegistry, tmdbService: TmdbService) {
    const requests = new Counter({
      name: 'filmott_tmdb_requests_total',
      help: 'HTTP requests sent to TMDB, by request kind (task) and outcome. Each retry counts as one request. failed includes requests cancelled after they were sent.',
      labelNames: ['task', 'outcome'],
      registers: [metricsRegistry.registry],
    });
    // 재시작·slot 전환 뒤 첫 요청이 increase에서 빠지지 않도록 모든 조합을 0으로 만든다.
    for (const task of TMDB_REQUEST_KINDS) {
      for (const outcome of TMDB_REQUEST_OUTCOMES) {
        requests.inc({ task, outcome }, 0);
      }
    }
    tmdbService.observeRequests((task, outcome) => {
      try {
        requests.inc({ task, outcome });
      } catch (error) {
        // 계측 실패가 TMDB 응답 처리를 바꾸지 않게 한다.
        this.logger.warn(
          `TMDB 요청 지표 기록 실패: ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    });
  }
}
