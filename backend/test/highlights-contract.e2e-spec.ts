import type { InternalAxiosRequestConfig } from 'axios';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { Content } from '../src/contents/content.entity';
import { HighlightsSyncService } from '../src/highlights/services/highlights-sync.service';
import { StreamingHighlight } from '../src/highlights/streaming-highlight.entity';
import { ContentMetadata } from '../src/recommendation/content-metadata.entity';
import { ContentMetadataService } from '../src/recommendation/content-metadata.service';
import { UserRole } from '../src/users/enums/user-role.enum';
import { createContractApp } from './contracts/contract-app';
import {
  completionResponse,
  embeddingResponse,
} from './contracts/openai-fixtures';
import { resetIntegrationDatabase } from './integration/helpers/database';
import { createIntegrationFixtures } from './integration/helpers/fixtures';

const DAY_MS = 24 * 60 * 60 * 1000;
const kst = (date: Date) =>
  date.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
const day = (offset: number) => kst(new Date(Date.now() + offset * DAY_MS));
const at = (offset: number) =>
  Math.floor((Date.now() + offset * DAY_MS) / 1000);
const provider = (id: number) => ({
  flatrate: [{ provider_id: id, provider_name: 'x', logo_path: '/x' }],
});

interface HighlightsBody {
  popular: {
    service: { id: string; name: string };
    contents: { title: string }[];
  }[];
  upcoming: {
    serviceName: string;
    releaseDate: string;
    season: number | null;
    content: { title: string };
  }[];
}

describe('OTT 인기작·공개 예정작 실제 HTTP·수집·DB 계약', () => {
  let harness: Awaited<ReturnType<typeof createContractApp>>;
  let db: DataSource;
  let fixtures: ReturnType<typeof createIntegrationFixtures>;
  let respond: (config: InternalAxiosRequestConfig) => unknown;
  let tokens: { admin: string; user: string };
  /** metadata 설명 생성 응답. 값을 바꿔 지연·실패를 만든다. */
  let describeContent: () => Promise<Response>;
  let metadataBatch: jest.SpyInstance;
  const api = () => request(harness.app.getHttpServer());

  /** 순위: `service/show_type`별 tmdbId 목록, 예정작: item_type별 변경 목록 */
  let top: Record<string, unknown[]>;
  let changes: Record<string, Record<string, unknown>[]>;
  let tmdb: Record<string, unknown>;
  let failing: Set<string>;
  let pageSize: number;

  beforeEach(async () => {
    top = {};
    changes = { show: [], season: [] };
    tmdb = {};
    failing = new Set();
    pageSize = 25;
    respond = (config) => {
      const params = config.params as Record<string, string>;
      const path = config.url ?? '';
      if (config.baseURL === 'https://api.movieofthenight.com/v4') {
        expect(config.headers.get('X-API-Key')).toBe('contract-streaming-key');
        expect(params.country).toBe('kr');
        const key =
          path === '/shows/top'
            ? `${params.service}/${params.show_type}`
            : params.item_type;
        if (failing.has(key) || failing.has('*')) throw new Error('api down');
        if (path === '/shows/top') return top[key] ?? [];
        if (path === '/changes') {
          // cursor가 다음 위치라, 넘겨주지 않으면 첫 쪽만 되풀이된다.
          const from = Number(params.cursor ?? 0);
          const to = from + pageSize;
          return {
            changes: changes[key].slice(from, to).map((change) => ({
              ...change,
              showId: change.tmdbId,
            })),
            shows: Object.fromEntries(
              changes[key].map(({ tmdbId, year }) => [
                String(tmdbId),
                { tmdbId, releaseYear: year },
              ]),
            ),
            hasMore: to < changes[key].length,
            nextCursor: String(to),
          };
        }
      }
      if (path in tmdb) {
        const value = tmdb[path];
        if (value instanceof Error) throw value;
        return value;
      }
      throw new Error(`미등록 fixture: ${path}`);
    };
    describeContent = () => Promise.resolve(completionResponse('작품 설명'));
    harness = await createContractApp({
      openaiKey: 'contract-key',
      http: (config) => respond(config),
      fetch: (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/v1/chat/completions')) return describeContent();
        if (url.endsWith('/v1/embeddings'))
          return Promise.resolve(embeddingResponse('base64'));
        return Promise.reject(new Error(`미등록 fixture: ${url}`));
      },
    });
    db = harness.app.get(DataSource);
    metadataBatch = jest.spyOn(
      harness.app.get(ContentMetadataService),
      'batchCacheByContentIds',
    );
    await resetIntegrationDatabase(db);
    fixtures = createIntegrationFixtures(db);
    const jwt = harness.app.get(JwtService);
    const admin = await fixtures.user({ role: UserRole.ADMIN });
    const user = await fixtures.user();
    tokens = {
      admin: jwt.sign({ sub: admin.id }),
      user: jwt.sign({ sub: user.id }),
    };
  });

  /** 응답 뒤에도 도는 metadata 저장이 끝나기를 기다린다. */
  const settleMetadata = () =>
    Promise.allSettled(
      metadataBatch.mock.results.map(({ value }) => value as unknown),
    );

  afterEach(async () => {
    try {
      await settleMetadata();
      expect(harness.unexpected).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  const work = (tmdbId: number, title: string, extra: Partial<Content> = {}) =>
    fixtures.content({
      tmdbId,
      title,
      contentType: 'movie',
      posterUrl: '/p.jpg',
      overview: '줄거리',
      releaseDate: day(-30) as unknown as Date,
      originCountry: 'US',
      ...extra,
    });
  const refresh = (token = tokens.admin) =>
    api()
      .post('/api/highlights/refresh')
      .set('Cookie', `access_token=${token}`)
      .set('Authorization', `Bearer ${token}`);
  const read = async () =>
    (await api().get('/api/highlights').expect(200)).body as HighlightsBody;

  it('인기작은 OTT별로 시리즈와 영화를 번갈아 주고 잘못 연결된 작품을 빼야 한다', async () => {
    await work(1, '첫 영화');
    await work(2, '둘째 영화');
    await work(3, '첫 시리즈', { contentType: 'tv' });
    await work(4, '포스터 없음', { posterUrl: undefined });
    await work(5, '제공 정보 없는 옛 영화', {
      releaseDate: '1998-01-01' as unknown as Date,
      watchProviders: provider(337),
    });
    await work(6, '넷플릭스에 있는 옛 영화', {
      releaseDate: '1998-01-01' as unknown as Date,
      watchProviders: provider(8),
    });
    await work(7, '성인물', { adult: true });
    top['netflix/movie'] = [
      { tmdbId: 'movie/4' },
      { tmdbId: 'movie/1' },
      { tmdbId: 'movie/5' },
      { tmdbId: 'movie/7' },
      { tmdbId: null },
      { tmdbId: 'movie/1' },
      { tmdbId: 'movie/6' },
      { tmdbId: 'movie/2' },
    ];
    top['netflix/series'] = [{ tmdbId: 'tv/3' }, { tmdbId: 'movie/2' }];

    await refresh().expect(201);

    const { popular } = await read();
    expect(
      popular.map(({ service, contents }) => [
        service,
        contents.map(({ title }) => title),
      ]),
    ).toEqual([
      [
        { id: 'netflix', name: '넷플릭스' },
        ['첫 시리즈', '첫 영화', '넷플릭스에 있는 옛 영화', '둘째 영화'],
      ],
    ]);
  });

  it('공개 예정작은 신작과 새 시즌만 날짜순으로 줘야 한다', async () => {
    const old = (years: number) => day(-365 * years - 5) as unknown as Date;
    await work(11, '신작 영화');
    await work(12, '옛 외국 영화', { releaseDate: old(2) });
    await work(13, '지난 한국 드라마', {
      contentType: 'tv',
      releaseDate: old(2),
      originCountry: 'KR',
    });
    await work(14, '줄거리 없는 작품', { overview: '' });
    await work(15, '새 시즌', { contentType: 'tv', releaseDate: old(4) });
    await work(16, '옛 시즌 입고', { contentType: 'tv', releaseDate: old(4) });
    await work(17, '첫 시즌', { contentType: 'tv' });
    await work(18, '이미 공개됨');
    tmdb['/tv/15'] = {
      id: 15,
      seasons: [
        { season_number: 1, air_date: day(-1500) },
        { season_number: 2, air_date: null },
      ],
    };
    tmdb['/tv/16'] = {
      id: 16,
      seasons: [{ season_number: 5, air_date: day(-900) }],
    };
    const change = (tmdbId: string, timestamp: number | null, extra = {}) => ({
      tmdbId,
      timestamp,
      service: { id: 'netflix' },
      ...extra,
    });
    changes.show = [
      change('movie/11', at(9)),
      change('movie/11', at(12)),
      change('movie/12', at(1)),
      change('tv/13', at(5)),
      change('movie/14', at(2)),
      change('movie/18', at(-2)),
      change('movie/11', null),
    ];
    changes.season = [
      change('tv/15', at(3), { season: 2, service: { id: 'disney' } }),
      change('tv/16', at(3), { season: 5 }),
      change('tv/17', at(3), { season: 1 }),
    ];

    await refresh().expect(201);

    const { upcoming } = await read();
    expect(
      upcoming.map((item) => [
        item.releaseDate,
        item.serviceName,
        item.content.title,
        item.season,
      ]),
    ).toEqual([
      [day(3), '디즈니+', '새 시즌', 2],
      [day(5), '넷플릭스', '지난 한국 드라마', null],
      [day(9), '넷플릭스', '신작 영화', null],
    ]);
  });

  it('실패하거나 빈 목록은 이전 것을 남기고, 받은 목록만 교체해야 한다', async () => {
    await work(1, '이전 영화');
    await work(2, '이전 시리즈', { contentType: 'tv' });
    await work(3, '새 디즈니 영화');
    top['netflix/movie'] = [{ tmdbId: 'movie/1' }];
    top['netflix/series'] = [{ tmdbId: 'tv/2' }];
    top['disney/movie'] = [{ tmdbId: 'movie/1' }];
    await refresh().expect(201);

    failing.add('netflix/movie');
    top['netflix/series'] = [];
    top['disney/movie'] = [{ tmdbId: 'movie/3' }];
    const { body } = await refresh().expect(201);
    expect(body).toEqual({ saved: 1, failedLists: ['popular:netflix:movie'] });

    const { popular } = await read();
    expect(
      popular.map(({ contents }) => contents.map(({ title }) => title)),
    ).toEqual([['이전 시리즈', '이전 영화'], ['새 디즈니 영화']]);
  });

  it('모두 실패하면 수집은 502로 끝나고 화면에는 이전 목록이 남아야 한다', async () => {
    await work(1, '이전 영화');
    top['netflix/movie'] = [{ tmdbId: 'movie/1' }];
    await refresh().expect(201);

    failing.add('*');
    await refresh().expect(502);

    expect((await read()).popular[0].contents[0].title).toBe('이전 영화');
  });

  /** 저장된 지 이틀 된 것으로 만든다. */
  const age = (tmdbId: number) =>
    db.query(
      `UPDATE contents SET updated_at = now() - interval '2 days' WHERE tmdb_id = $1`,
      [tmdbId],
    );

  it('저장된 정보가 오래돼 탈락한 작품은 TMDB에서 새로 받아 다시 판정해야 한다', async () => {
    const old = { releaseDate: '1998-01-01' as unknown as Date };
    await work(21, '새로 입고된 옛 영화', old);
    await work(22, '방금 확인한 옛 영화', old);
    await age(21);
    tmdb['/movie/21'] = {
      id: 21,
      title: '새로 입고된 옛 영화',
      release_date: '1998-01-01',
      poster_path: '/p.jpg',
      'watch/providers': { results: { KR: provider(8) } },
    };
    top['netflix/movie'] = [{ tmdbId: 'movie/21' }, { tmdbId: 'movie/22' }];

    await refresh().expect(201);

    expect(
      (await read()).popular[0].contents.map(({ title }) => title),
    ).toEqual(['새로 입고된 옛 영화']);
  });

  it('제작 국가가 비어 신작 기준에 못 미친 한국 예정작도 새로 받아 다시 판정해야 한다', async () => {
    const released = day(-700);
    await work(51, '한국 드라마', {
      contentType: 'tv',
      originCountry: null,
      releaseDate: released as unknown as Date,
    });
    await age(51);
    tmdb['/tv/51'] = {
      id: 51,
      name: '한국 드라마',
      overview: '줄거리',
      poster_path: '/p.jpg',
      first_air_date: released,
      origin_country: ['KR'],
    };
    changes.show = [
      { tmdbId: 'tv/51', timestamp: at(3), service: { id: 'netflix' } },
    ];

    await refresh().expect(201);

    expect((await read()).upcoming.map(({ content }) => content.title)).toEqual(
      ['한국 드라마'],
    );
  });

  it('작품 몇 개의 TMDB 오류는 그 작품만 빼고, 많으면 이전 목록을 남겨야 한다', async () => {
    const ids = [31, 32, 33, 34];
    for (const id of ids) {
      await work(id, `시즌 ${id}`, { contentType: 'tv' });
      tmdb[`/tv/${id}`] = { id, seasons: [] };
    }
    changes.season = ids.map((id) => ({
      tmdbId: `tv/${id}`,
      timestamp: at(3),
      service: { id: 'netflix' },
      season: 2,
    }));
    const titles = async () =>
      (await read()).upcoming.map(({ content }) => content.title);

    tmdb['/tv/32'] = new Error('tmdb down');
    await refresh().expect(201);
    expect(await titles()).toEqual(['시즌 31', '시즌 33', '시즌 34']);

    tmdb['/tv/33'] = new Error('tmdb down');
    top['netflix/series'] = [{ tmdbId: 'tv/31' }];
    const { body } = await refresh().expect(201);
    expect(body).toEqual({ saved: 1, failedLists: ['upcoming'] });
    expect(await titles()).toEqual(['시즌 31', '시즌 33', '시즌 34']);
  });

  it('오류 없이 모두 비어 오면 성공으로 처리하지 않아야 한다', async () => {
    top['netflix/movie'] = [{ tmdbId: '형식이 바뀐 id' }];
    await refresh().expect(502);
  });

  it('공개 예정작은 다음 쪽까지 읽고 공개 시각을 한국 날짜로 저장해야 한다', async () => {
    pageSize = 1;
    await work(41, '첫 쪽');
    await work(42, '둘째 쪽');
    const utcDay = (offset: number) =>
      new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
    const change = (tmdbId: string, time: string) => ({
      tmdbId,
      timestamp: Date.parse(time) / 1000,
      service: { id: 'netflix' },
    });
    changes.show = [
      change('movie/41', `${utcDay(5)}T14:59:59Z`),
      change('movie/42', `${utcDay(5)}T15:00:00Z`),
    ];

    await refresh().expect(201);

    expect(
      (await read()).upcoming.map(({ content, releaseDate }) => [
        content.title,
        releaseDate,
      ]),
    ).toEqual([
      ['첫 쪽', utcDay(5)],
      ['둘째 쪽', utcDay(6)],
    ]);
  });

  it('수집이 길어지면 먼저 응답하고, 그동안의 요청은 새 수집을 시작하지 않아야 한다', async () => {
    await work(1, '영화');
    top['netflix/movie'] = [{ tmdbId: 'movie/1' }];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = respond;
    respond = async (config) => {
      await gate;
      return original(config);
    };
    const sync = harness.app.get(HighlightsSyncService);

    expect(await sync.refreshWithin(10)).toEqual({ running: true });
    const joined = sync.refresh();
    release();

    expect(await joined).toEqual({ saved: 1, failedLists: [] });
    // 순위 8개와 예정작 2종을 한 번씩만 부른다.
    expect(harness.httpCalls).toHaveLength(10);
    expect((await read()).popular[0].contents[0].title).toBe('영화');
  });

  it('두 슬롯이 같은 목록을 동시에 바꿔도 실패하지 않아야 한다', async () => {
    const content = await work(1, '영화');
    const sync = harness.app.get(HighlightsSyncService);
    const draft = {
      service: 'netflix',
      contentId: content.id,
      releaseDate: null,
      season: null,
      recommendable: false,
    };
    await Promise.all(
      Array.from({ length: 8 }, () =>
        sync['replaceList']('popular:netflix:movie', [draft]),
      ),
    );
    expect(await db.getRepository(StreamingHighlight).count()).toBe(1);
  });

  it('7일 넘게 갱신되지 않은 목록과 지난 공개 예정작은 숨겨야 한다', async () => {
    const content = await work(1, '작품');
    const row = (values: Partial<StreamingHighlight>) =>
      db.getRepository(StreamingHighlight).save({
        listKey: 'upcoming',
        position: 0,
        service: 'netflix',
        contentId: content.id,
        releaseDate: null,
        season: null,
        ...values,
      });
    await row({
      listKey: 'popular:netflix:movie',
      fetchedAt: new Date(Date.now() - 8 * DAY_MS),
    });
    await row({ position: 1, releaseDate: day(-1) });
    await row({ position: 2, releaseDate: day(0) });

    const { popular, upcoming } = await read();
    expect(popular).toEqual([]);
    expect(upcoming.map(({ releaseDate }) => releaseDate)).toEqual([day(0)]);
  });

  it('수동 수집은 관리자만 할 수 있고 외부 API를 부르지 않고 거부해야 한다', async () => {
    await api().post('/api/highlights/refresh').expect(401);
    await refresh(tokens.user).expect(403);
    expect(harness.httpCalls).toEqual([]);
  });

  it('저장한 인기작만 추천 metadata를 만들고 이미 있으면 다시 만들지 않아야 한다', async () => {
    const existing = await work(1, '이미 준비된 영화', {
      watchProviders: provider(8),
    });
    const added = await work(2, '새 인기 영화', {
      watchProviders: provider(8),
    });
    await work(3, '공개 예정 영화', { watchProviders: provider(8) });
    await work(4, '제공 정보 없는 신작');
    await fixtures.contentMetadata({
      contentId: existing.id,
      description: '기존 설명',
    });
    top['netflix/movie'] = [
      { tmdbId: 'movie/1' },
      { tmdbId: 'movie/2' },
      { tmdbId: 'movie/4' },
    ];
    changes.show = [
      { tmdbId: 'movie/3', timestamp: at(3), service: { id: 'netflix' } },
    ];

    const { body } = await refresh().expect(201);
    await settleMetadata();

    expect(body).toEqual({ saved: 4, failedLists: [] });
    const saved = await db
      .getRepository(ContentMetadata)
      .find({ order: { contentId: 'ASC' } });
    expect(
      saved.map(({ contentId, description }) => [contentId, description]),
    ).toEqual([
      [existing.id, '기존 설명'],
      [added.id, '작품 설명'],
    ]);
  });

  it('metadata 생성을 기다리지 않고 응답하며, 실패해도 저장한 목록은 남아야 한다', async () => {
    await work(1, '영화', { watchProviders: provider(8) });
    top['netflix/movie'] = [{ tmdbId: 'movie/1' }];
    let release: (response: Response) => void = () => {};
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    describeContent = () => {
      markStarted();
      return new Promise<Response>((resolve) => (release = resolve));
    };

    try {
      const { body } = await refresh().expect(201);
      expect(body).toEqual({ saved: 1, failedLists: [] });
      await started;
    } finally {
      release(
        Response.json(
          { error: { message: '실패', type: 'invalid_request_error' } },
          { status: 400 },
        ),
      );
    }
    await settleMetadata();

    expect(await db.getRepository(ContentMetadata).count()).toBe(0);
    expect((await read()).popular[0].contents[0].title).toBe('영화');
  });

  it('cron은 API 키가 없으면 외부 호출 없이 건너뛰어야 한다', async () => {
    const sync = harness.app.get(HighlightsSyncService);
    jest.spyOn(sync['streamingService'], 'isConfigured').mockReturnValue(false);

    await sync.scheduleRefresh();

    expect(harness.httpCalls).toEqual([]);
    await refresh().expect(503);
  });
});
