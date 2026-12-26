import { DataSource } from 'typeorm';
import { Ranking } from '../src/contents/ranking.entity';
import { Content } from '../src/contents/content.entity';
import { ContentMetadata } from '../src/recommendation/content-metadata.entity';
import { ContentMetadataService } from '../src/recommendation/content-metadata.service';
import { KoreanTvDiscoveryService } from '../src/recommendation/korean-tv-discovery.service';
import { createContractApp } from './contracts/contract-app';
import {
  completionResponse,
  embeddingResponse,
} from './contracts/openai-fixtures';
import { createIntegrationFixtures } from './integration/helpers/fixtures';
import { resetIntegrationDatabase } from './integration/helpers/database';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const fixedTime = new Date('2026-09-07T00:00:00Z');
const flatrate = {
  flatrate: [
    { provider_id: 8, provider_name: 'Netflix', logo_path: '/netflix.png' },
  ],
};
const detail = (id: number) => ({
  id,
  name: '고정 작품',
  original_name: 'Fixed TV',
  first_air_date: '2026-01-01',
  overview: '고정 줄거리',
  poster_path: '/poster.jpg',
  vote_average: 8,
  vote_count: 100,
  adult: false,
  genres: [{ id: 18, name: 'Drama' }],
  origin_country: ['KR'],
  credits: { cast: [], crew: [] },
  'watch/providers': { results: { KR: flatrate } },
});

describe('한국 TV 예약→수집 실제 업무·DB 계약', () => {
  let harness: Awaited<ReturnType<typeof createContractApp>>;
  let db: DataSource;
  let fixtures: ReturnType<typeof createIntegrationFixtures>;
  let discovery: KoreanTvDiscoveryService;
  let responses: Map<string, unknown>;
  let sdkCalls: { path: string; body: Record<string, unknown> }[];
  let descriptionResponse: () => Promise<Response>;
  let blocked: ReturnType<typeof deferred<Response>> | undefined;
  let foregrounds: Promise<unknown>[];
  let batch: jest.SpyInstance;

  beforeEach(async () => {
    responses = new Map();
    sdkCalls = [];
    blocked = undefined;
    foregrounds = [];
    descriptionResponse = async () => completionResponse('고정 metadata 설명');
    harness = await createContractApp({
      openaiKey: 'contract-key',
      http: (config) => {
        const path =
          config.url === '/discover/tv'
            ? `/discover/tv?page=${Number(config.params?.page)}`
            : (config.url ?? '');
        if (!responses.has(path)) throw new Error(`미등록 fixture: ${path}`);
        const value = responses.get(path);
        if (value instanceof Error) throw value;
        return structuredClone(value);
      },
      fetch: async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith('https://api.openai.com/v1/'))
          throw new Error(`미등록 fixture: ${url}`);
        if (typeof init?.body !== 'string')
          throw new Error('SDK JSON body 없음');
        const body: unknown = JSON.parse(init.body);
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new Error('SDK body 형식 오류');
        const call = {
          path: new URL(url).pathname,
          body: body as Record<string, unknown>,
        };
        sdkCalls.push(call);
        if (call.path === '/v1/embeddings')
          return embeddingResponse(call.body.encoding_format);
        if (
          call.path === '/v1/chat/completions' &&
          call.body.max_completion_tokens === 2048
        )
          return descriptionResponse();
        throw new Error(`미등록 SDK fixture: ${call.path}`);
      },
    });
    db = harness.app.get(DataSource);
    await resetIntegrationDatabase(db);
    fixtures = createIntegrationFixtures(db);
    discovery = harness.app.get(KoreanTvDiscoveryService);
    batch = jest.spyOn(
      harness.app.get(ContentMetadataService),
      'batchCacheByContentIds',
    );
    jest.useFakeTimers({
      now: fixedTime,
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'nextTick',
        'hrtime',
        'performance',
        'queueMicrotask',
      ],
    });
  });

  async function settleBackground() {
    const results = await Promise.allSettled(
      batch.mock.results
        .filter((result) => result.type === 'return')
        .map((result) => result.value),
    );
    expect(results.filter((result) => result.status === 'rejected')).toEqual(
      [],
    );
  }
  afterEach(async () => {
    if (!harness) return;
    try {
      blocked?.resolve(completionResponse('정리용 설명'));
      await Promise.allSettled(foregrounds);
      await settleBackground();
      expect(harness.unexpected).toEqual([]);
    } finally {
      batch.mockRestore();
      jest.useRealTimers();
      await harness.close();
    }
  });
  const revalidations = () =>
    harness.fetchCalls.filter((call) =>
      call.url.endsWith('/internal/revalidate'),
    );

  it('Discover 두 페이지의 부분 상세 실패를 허용하고 rankings와 revalidation은 변경하지 않아야 한다', async () => {
    const saved = await fixtures.ranking({});
    const before = await db
      .getRepository(Ranking)
      .findOneByOrFail({ id: saved.id });
    responses.set('/discover/tv?page=1', {
      page: 1,
      total_pages: 2,
      total_results: 2,
      results: [{ id: 101 }],
    });
    responses.set('/discover/tv?page=2', {
      page: 2,
      total_pages: 2,
      total_results: 2,
      results: [{ id: 102 }],
    });
    responses.set('/tv/101', detail(101));
    responses.set('/tv/102', new Error('부분 상세 실패'));
    await discovery.fetchKoreanTvDiscover();
    await settleBackground();
    const calls = harness.httpCalls.filter(
      (call) => call.url === '/discover/tv',
    );
    expect(calls.map((call) => call.params.page)).toEqual([1, 2]);
    expect(calls[0].params).toMatchObject({
      with_origin_country: 'KR',
      sort_by: 'first_air_date.desc',
      'first_air_date.gte': '2026-03-07',
      'first_air_date.lte': '2026-09-07',
    });
    expect(await db.getRepository(Ranking).find()).toEqual([before]);
    expect(await db.getRepository(Content).countBy({ tmdbId: 102 })).toBe(0);
    const content = await db
      .getRepository(Content)
      .findOneByOrFail({ tmdbId: 101, contentType: 'tv' });
    expect(
      await db
        .getRepository(ContentMetadata)
        .countBy({ contentId: content.id }),
    ).toBe(1);
    expect(revalidations()).toEqual([]);
  });

  it.each([false, true])(
    'metadata background 완료를 기다리지 않고 수집이 반환되어야 한다 (실패=%s)',
    async (fail) => {
      const page = { page: 1, total_pages: 1, total_results: 1 };
      responses.set('/discover/tv?page=1', { ...page, results: [{ id: 101 }] });
      responses.set('/discover/tv?page=2', { ...page, results: [] });
      responses.set('/tv/101', detail(101));
      blocked = deferred<Response>();
      const started = deferred<void>();
      descriptionResponse = () => {
        started.resolve(undefined);
        return blocked!.promise;
      };
      const foreground = discovery.fetchKoreanTvDiscover();
      foregrounds.push(foreground);
      try {
        await started.promise;
        // 설명 생성이 막혀 있어도 수집은 끝나야 한다.
        await foreground;
        expect(await db.getRepository(ContentMetadata).count()).toBe(0);
      } finally {
        blocked.resolve(
          fail
            ? Response.json(
                {
                  error: {
                    message: '고정 metadata 실패',
                    type: 'invalid_request_error',
                  },
                },
                { status: 400 },
              )
            : completionResponse('고정 metadata 설명'),
        );
        await settleBackground();
      }
      expect(await db.getRepository(Content).count()).toBe(1);
      expect(await db.getRepository(ContentMetadata).count()).toBe(
        fail ? 0 : 1,
      );
      expect(sdkCalls.map((call) => call.path)).toEqual(
        fail
          ? ['/v1/chat/completions']
          : ['/v1/chat/completions', '/v1/embeddings'],
      );
    },
  );
});
