import { Logger } from '@nestjs/common';
import type { HttpService } from '@nestjs/axios';
import { AxiosError, AxiosHeaders } from 'axios';
import { of, throwError } from 'rxjs';
import { TmdbService } from '../integrations/tmdb/tmdb.service';
import {
  TMDB_REQUEST_KINDS,
  TMDB_REQUEST_OUTCOMES,
} from '../integrations/tmdb/tmdb-request';
import { METRIC_LABEL_VALUE_PATTERN } from './metric-labels';
import { MetricsRegistry } from './metrics-registry';
import { TmdbRequestMetrics } from './tmdb-request-metrics';

describe('TMDB 요청 수 계측', () => {
  const get = jest.fn();
  let registry: MetricsRegistry;
  let tmdb: TmdbService;

  const failure = (code: string, status?: number) => {
    const config = { headers: new AxiosHeaders() };
    return throwError(
      () =>
        new AxiosError(
          'fixture',
          code,
          config,
          undefined,
          status === undefined
            ? undefined
            : { status, statusText: '', headers: {}, config, data: {} },
        ),
    );
  };
  const samples = async () =>
    (await registry.registry.metrics())
      .split('\n')
      .filter((line) => line && !line.startsWith('#'));
  /** 0이 아닌 series만 `종류 결과 건수`로 읽는다. */
  const counted = async () =>
    (await samples())
      .map((line) =>
        line.replace(/^.*task="(\w+)",outcome="(\w+)"\} /, '$1 $2 '),
      )
      .filter((line) => !line.endsWith(' 0'));

  beforeEach(() => {
    get.mockReset();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    registry = new MetricsRegistry();
    tmdb = new TmdbService({ get } as unknown as HttpService);
    new TmdbRequestMetrics(registry, tmdb);
  });
  afterEach(() => jest.restoreAllMocks());

  it('요청 전에 고정된 종류와 결과의 모든 조합이 0으로 보여야 한다', async () => {
    expect(await samples()).toEqual(
      TMDB_REQUEST_KINDS.flatMap((task) =>
        TMDB_REQUEST_OUTCOMES.map(
          (outcome) =>
            `filmott_tmdb_requests_total{task="${task}",outcome="${outcome}"} 0`,
        ),
      ),
    );
    for (const value of [...TMDB_REQUEST_KINDS, ...TMDB_REQUEST_OUTCOMES])
      expect(value).toMatch(METRIC_LABEL_VALUE_PATTERN);
  });

  it('호출한 기능을 고정된 종류로 세고 id를 label에 남기지 않아야 한다', async () => {
    get.mockImplementation(() =>
      of({ data: { results: [], combined_credits: { cast: [], crew: [] } } }),
    );

    await tmdb.getDetails(603, 'movie');
    await tmdb.getDetails(1399, 'tv');
    await tmdb.getPerson(287);
    await tmdb.getPersonCredits(287);
    await tmdb.searchMulti('검색어');
    await tmdb.searchByType('검색어', 'person');
    await tmdb.discoverByFilters('tv');
    await tmdb.getPopular('movie');
    await tmdb.getNowPlaying();
    await tmdb.getWatchProviders(603, 'movie');

    expect(await counted()).toEqual([
      'content_detail succeeded 2',
      'person succeeded 2',
      'search succeeded 2',
      'discover succeeded 1',
      'other succeeded 3',
    ]);
  });

  it.each([
    ['404는 한 번', 'ERR_BAD_REQUEST', 404, 'not_found 1'],
    ['429는 한 번', 'ERR_BAD_REQUEST', 429, 'rate_limited 1'],
    ['401은 한 번', 'ERR_BAD_REQUEST', 401, 'failed 1'],
    ['500은 재시도까지 두 번', 'ERR_BAD_RESPONSE', 500, 'failed 2'],
    ['연결 실패는 재시도까지 두 번', 'ETIMEDOUT', undefined, 'failed 2'],
  ])('%s 세야 한다', async (_name, code, status, expected) => {
    get.mockReturnValue(failure(code, status));

    await expect(tmdb.getDetails(1, 'movie')).rejects.toThrow();

    expect(await counted()).toEqual([`content_detail ${expected}`]);
  });

  it('재시도로 성공하면 실패한 요청과 성공한 요청을 한 건씩 세야 한다', async () => {
    get
      .mockReturnValueOnce(failure('ECONNRESET', 200))
      .mockReturnValueOnce(of({ data: { id: 1 } }));

    await tmdb.getDetails(1, 'movie');

    expect(await counted()).toEqual([
      'content_detail succeeded 1',
      'content_detail failed 1',
    ]);
  });

  it('보낸 뒤 취소한 요청은 세고, 보내기 전에 취소된 요청은 세지 않아야 한다', async () => {
    const controller = new AbortController();
    get.mockImplementation(() => {
      controller.abort();
      return failure('ERR_CANCELED');
    });

    for (let count = 0; count < 2; count += 1) {
      await expect(
        tmdb.searchByType('검색어', 'movie', 1, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
    }

    expect(await counted()).toEqual(['search failed 1']);
  });
});
