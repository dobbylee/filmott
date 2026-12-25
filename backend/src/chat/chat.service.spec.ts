import { ContentCatalogService } from '../contents/services/content-catalog.service';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { OpenAIModule } from '../integrations/openai/openai.module';
import { BadRequestException, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ChatService } from './chat.service';
import { ContentMetadataService } from '../recommendation/content-metadata.service';
import { RecommendationSearchService } from '../recommendation/recommendation-search.service';
import type { SimilarContent } from '../recommendation/recommendation.types';

import { IntentAnalyzerService, ParsedIntent } from './intent-analyzer';
import { ContentDiscoveryService } from '../contents/services/content-discovery.service';
import { ChatContextService } from './chat-context.service';
import { RecommendationCandidateService } from '../recommendation/recommendation-candidate.service';
import { ChatResponseStreamService } from './chat-response-stream.service';
import { Watchlist } from '../watchlist/watchlist.entity';
import { Review } from '../reviews/review.entity';
import { User } from '../users/user.entity';
import { Content } from '../contents/content.entity';
import { UserPreference } from './user-preference';
import { CHAT_RESPONSE_FORMAT } from './structured-chat-response';
import { ChatMetrics } from './chat-metrics';
import { MetricsRegistry } from '../monitoring/metrics-registry';
import { Gauge, Histogram } from '@prometheus-io/client';

// extractUserPreference mock
const mockExtractUserPreference = jest.fn<UserPreference, []>();
jest.mock('./user-preference', () => ({
  extractUserPreference: (...args: unknown[]) =>
    mockExtractUserPreference(...(args as [])),
  enrichQueryWithPreference: (query: string) => query,
}));

// OpenAI SDK mock
const mockStreamCreate = jest.fn();

jest.mock('openai', () => {
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      chat: {
        completions: {
          stream: mockStreamCreate,
        },
      },
    })),
  };
});

describe('ChatService', () => {
  let service: ChatService;
  let recommendationCandidateService: RecommendationCandidateService;

  const mockMetadataService = {
    hasAnyMetadata: jest.fn(),
    cacheContentMetadata: jest.fn().mockResolvedValue(undefined),
    batchCacheByContentIds: jest
      .fn()
      .mockResolvedValue({ cached: 0, skipped: 0, failed: 0 }),
  };

  const mockRecommendationSearchService = {
    searchSimilar: jest.fn(),
    searchWithFilters: jest.fn(),
  };

  const mockIntentAnalyzerService = {
    analyzeIntent: jest.fn(),
    buildSemanticQuery: jest.fn(),
  };

  const mockContentDiscoveryService = {
    findOrFetchByTmdbId: jest.fn(),
    searchContents: jest.fn(),
  };

  const mockWatchlistRepo = {
    createQueryBuilder: jest.fn(),
  };

  const mockReviewRepo = {
    createQueryBuilder: jest.fn(),
  };

  const mockUserRepo = {
    findOne: jest.fn(),
  };

  const mockContentRepo = {
    findOne: jest.fn(),
  };

  const mockStatementTimeoutQuery = jest.fn().mockResolvedValue([]);
  const mockDataSource = {
    query: jest.fn().mockResolvedValue([]),
    transaction: jest.fn(
      async (
        callback: (manager: {
          query: (query: string, parameters?: unknown[]) => Promise<unknown>;
        }) => Promise<unknown>,
      ) =>
        callback({
          query: async (query, parameters) => {
            if (query.includes("set_config('statement_timeout'")) {
              return mockStatementTimeoutQuery(query, parameters);
            }
            return mockDataSource.query(query, parameters);
          },
        }),
    ),
  };

  const mockConfigService = {
    get: jest.fn().mockReturnValue('test-openai-key'),
  };

  async function* createChatStream(
    chunks: string[],
    finishReason: 'stop' | 'length' | 'content_filter' | null = 'stop',
  ) {
    for (const content of chunks) {
      yield {
        choices: [
          {
            delta: { content },
          },
        ],
      };
    }
    if (finishReason) {
      yield {
        choices: [
          {
            delta: {},
            finish_reason: finishReason,
          },
        ],
      };
    }
  }

  function createParsedChatStream(
    chunks: Array<{ content: string; parsed: unknown }>,
    finishReason: 'stop' | 'length' | 'content_filter' | null = 'stop',
  ) {
    const listeners = new Set<
      (event: { delta: string; parsed: unknown }) => void
    >();
    let aborted = false;

    return {
      on(
        event: string,
        listener: (event: { delta: string; parsed: unknown }) => void,
      ) {
        if (event === 'content.delta') listeners.add(listener);
        return this;
      },
      off(
        event: string,
        listener: (event: { delta: string; parsed: unknown }) => void,
      ) {
        if (event === 'content.delta') listeners.delete(listener);
        return this;
      },
      abort() {
        aborted = true;
      },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          if (aborted) return;
          for (const listener of listeners) {
            listener({ delta: chunk.content, parsed: chunk.parsed });
          }
          if (aborted) return;
          yield {
            choices: [{ delta: { content: chunk.content } }],
          };
        }
        if (finishReason && !aborted) {
          yield {
            choices: [{ delta: {}, finish_reason: finishReason }],
          };
        }
      },
    };
  }

  const mockStreamingResponse = (chunks: string[]) => {
    mockStreamCreate.mockImplementation(() => createChatStream(chunks));
  };

  const structuredResponse = (
    recommendations: Array<{
      tmdbId: number;
      contentType: 'movie' | 'tv';
      reason: string;
    }> = [],
    message = '추천 결과입니다.',
    followUpQuestion = '',
  ) => JSON.stringify({ recommendations, message, followUpQuestion });

  const mockIncompleteStreamingResponse = (
    chunks: string[],
    finishReason: 'length' | 'content_filter' | null,
  ) => {
    mockStreamCreate.mockImplementation(() =>
      createChatStream(chunks, finishReason),
    );
  };

  let metricsRegistry: MetricsRegistry;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [OpenAIModule],
      providers: [
        ChatService,
        ChatContextService,
        RecommendationCandidateService,
        ChatResponseStreamService,
        ChatMetrics,
        MetricsRegistry,
        { provide: ContentMetadataService, useValue: mockMetadataService },
        {
          provide: RecommendationSearchService,
          useValue: mockRecommendationSearchService,
        },
        { provide: IntentAnalyzerService, useValue: mockIntentAnalyzerService },
        {
          provide: ContentDiscoveryService,
          useValue: mockContentDiscoveryService,
        },
        {
          provide: ContentCatalogService,
          useValue: mockContentDiscoveryService,
        },
        { provide: getRepositoryToken(Watchlist), useValue: mockWatchlistRepo },
        { provide: getRepositoryToken(Review), useValue: mockReviewRepo },
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getRepositoryToken(Content), useValue: mockContentRepo },
        { provide: DataSource, useValue: mockDataSource },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(mockConfigService)
      .compile();

    service = module.get<ChatService>(ChatService);
    metricsRegistry = module.get(MetricsRegistry);
    recommendationCandidateService = module.get<RecommendationCandidateService>(
      RecommendationCandidateService,
    );
    mockStreamingResponse([structuredResponse()]);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('sendMessageStream', () => {
    const emptyIntent: ParsedIntent = {
      ottProviderNames: [],
      countries: [],
      excludeCountries: [],
      personNames: [],
      referenceTitles: [],
      dateRange: null,
      contentType: null,
      genres: [],
      confidence: 'low',
    };

    const defaultEmptyPreference: UserPreference = {
      preferredGenres: [],
      preferredCountries: [],
      ottProviderNames: [],
      hasData: false,
      excludeGenres: [],
      excludePersonNames: [],
    };

    const setupEmptyUserContext = () => {
      const emptyQb = {
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };

      mockReviewRepo.createQueryBuilder.mockReturnValue(emptyQb);
      mockWatchlistRepo.createQueryBuilder.mockReturnValue(emptyQb);
      mockUserRepo.findOne.mockResolvedValue({
        id: 1,
        subscribedOtts: ['netflix'],
      });
      mockMetadataService.hasAnyMetadata.mockResolvedValue(true);
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockImplementation(
        (query: string) => query,
      );
      mockExtractUserPreference.mockReturnValue({ ...defaultEmptyPreference });
    };

    it('스트리밍 추천 ID가 후보와 매칭되면 text/recommendations/done 이벤트를 순서대로 emit해야 한다', async () => {
      setupEmptyUserContext();

      const candidates: SimilarContent[] = [
        {
          contentId: 1,
          tmdbId: 496243,
          contentType: 'movie',
          title: '기생충',
          posterUrl: '/poster.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 8.6,
          description: '어두운 스릴러',
          similarity: 0.95,
          director: '봉준호',
          originCountry: 'KR',
          overview: null,
        },
      ];
      mockRecommendationSearchService.searchSimilar.mockResolvedValue(
        candidates,
      );

      mockStreamingResponse([
        structuredResponse(
          [
            {
              tmdbId: 496243,
              contentType: 'movie',
              reason: '봉준호 감독의 걸작입니다.',
            },
          ],
          '좋은 영화를 추천해 드릴게요!',
        ),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await service.sendMessageStream(1, '추천해줘', [], emit);

      // text 이벤트 확인
      const textEvents = emittedEvents.filter((e) => e.event === 'text');
      expect(textEvents.length).toBeGreaterThan(0);
      expect(
        textEvents.map((e) => (e.data as { content: string }).content).join(''),
      ).toContain('**기생충** - 봉준호 감독의 걸작입니다.');
      expect(emittedEvents.map((event) => event.event)).toEqual([
        'text',
        'recommendations',
        'done',
      ]);

      // recommendations 이벤트 확인 (후보 매칭 성공 시)
      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(1);
      const recs = (
        recEvents[0].data as { recommendations: { tmdbId: number }[] }
      ).recommendations;
      expect(recs[0].tmdbId).toBe(496243);

      // done 이벤트 확인
      const doneEvents = emittedEvents.filter((e) => e.event === 'done');
      expect(doneEvents).toHaveLength(1);
    });

    it('제목 없는 추천 이유만 받아 서버 제목을 붙이고 작품 사이에 빈 줄을 넣어야 한다', async () => {
      setupEmptyUserContext();
      const candidates: SimilarContent[] = [
        {
          contentId: 1,
          tmdbId: 76341,
          contentType: 'movie',
          title: '매드맥스: 분노의 도로',
          posterUrl: '/mad-max.jpg',
          genres: [{ id: 28, name: '액션' }],
          voteAverage: 8.1,
          description: '질주 액션',
          similarity: 0.95,
          director: '조지 밀러',
          originCountry: 'AU',
          overview: null,
        },
        {
          contentId: 2,
          tmdbId: 399566,
          contentType: 'movie',
          title: '고질라 VS. 콩',
          posterUrl: '/godzilla-vs-kong.jpg',
          genres: [{ id: 28, name: '액션' }],
          voteAverage: 7.6,
          description: '거대 전투',
          similarity: 0.9,
          director: '애덤 윙가드',
          originCountry: 'US',
          overview: null,
        },
        {
          contentId: 3,
          tmdbId: 146,
          contentType: 'movie',
          title: '와호장룡',
          posterUrl: '/crouching-tiger.jpg',
          genres: [{ id: 28, name: '액션' }],
          voteAverage: 7.8,
          description: '무협 액션',
          similarity: 0.85,
          director: '이안',
          originCountry: 'CN',
          overview: null,
        },
      ];
      mockRecommendationSearchService.searchSimilar.mockResolvedValue(
        candidates,
      );
      mockStreamingResponse([
        structuredResponse(
          [
            {
              tmdbId: 76341,
              contentType: 'movie',
              reason:
                '사막을 가르는 거친 추격전과 폭발적인 액션이 정말 시원하게 터져요. (wavve 가능) (액션+모험+SF 톤/질주 액션)',
            },
            {
              tmdbId: 399566,
              contentType: 'movie',
              reason:
                '거대한 생명체 간의 대결이 스펙터클하게 펼쳐져서 보는 내내 스트레스가 확 풀려요. (OTT 정보 없음) (액션+SF+모험 톤/스케일 액션)',
            },
            {
              tmdbId: 146,
              contentType: 'movie',
              reason:
                '무협 특유의 칼끝과 움직임이 살아 있는 액션이라 멋있고 시원한 타격감을 기대해도 좋아요. (Wavve/Watcha 가능) (모험+액션+로맨스 톤/격정 무협 액션)',
            },
          ],
          '',
          '액션 중에서도 미친 속도의 추격전과 스펙터클 전투 중 어느 쪽이 더 끌리세요?',
        ),
      ]);
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(
        1,
        '통쾌한 액션 영화 추천해줘',
        [],
        (event, data) => {
          emittedEvents.push({ event, data });
        },
      );

      const text = emittedEvents
        .filter((event) => event.event === 'text')
        .map((event) => (event.data as { content: string }).content)
        .join('');
      expect(text).toBe(
        '**매드맥스: 분노의 도로** - 사막을 가르는 거친 추격전과 폭발적인 액션이 정말 시원하게 터져요.\n\n' +
          '**고질라 VS. 콩** - 거대한 생명체 간의 대결이 스펙터클하게 펼쳐져서 보는 내내 스트레스가 확 풀려요.\n\n' +
          '**와호장룡** - 무협 특유의 칼끝과 움직임이 살아 있는 액션이라 멋있고 시원한 타격감을 기대해도 좋아요.\n\n' +
          '액션 중에서도 미친 속도의 추격전과 스펙터클 전투 중 어느 쪽이 더 끌리세요?',
      );
      expect(text).not.toContain('wavve');
      expect(text).not.toContain('OTT 정보');
      expect(emittedEvents.map((event) => event.event)).toEqual([
        'text',
        'recommendations',
        'done',
      ]);
    });

    it('구조화 응답에 추천작이 없으면 recommendations 이벤트를 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamingResponse([
        structuredResponse(
          [],
          '네, 어떤 장르를 좋아하시나요?',
          '원하는 분위기를 알려주시면 더 정확히 추천해 드릴게요.',
        ),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await service.sendMessageStream(1, '안녕', [], emit);

      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);

      const doneEvents = emittedEvents.filter((e) => e.event === 'done');
      expect(doneEvents).toHaveLength(1);
    });

    it('대시가 포함된 일반 안내 문장은 추천 제목으로 오인하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamingResponse([
        structuredResponse(
          [],
          '후보가 부족해요 - 선호하는 장르나 분위기를 더 알려주세요.',
        ),
      ]);
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(1, '추천해줘', [], (event, data) => {
        emittedEvents.push({ event, data });
      });

      const text = emittedEvents
        .filter((event) => event.event === 'text')
        .map((event) => (event.data as { content: string }).content)
        .join('');
      expect(text).toBe(
        '후보가 부족해요 - 선호하는 장르나 분위기를 더 알려주세요.',
      );
      expect(emittedEvents.some((event) => event.event === 'done')).toBe(true);
      expect(
        emittedEvents.some((event) => event.event === 'recommendations'),
      ).toBe(false);
    });

    it('완성되지 않은 구조화 JSON은 거부해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockContentDiscoveryService.searchContents.mockResolvedValue({
        results: [],
      });
      mockStreamingResponse(['{"message":']);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '리얼리티 예능 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');
    });

    it('JSON이 아닌 본문에 후보 제목이 있어도 추천 카드를 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 156400,
          contentType: 'tv',
          title: '피의 게임',
          posterUrl: '/blood-game.jpg',
          genres: [{ id: 10764, name: '리얼리티' }],
          voteAverage: 8.1,
          description: '두뇌 서바이벌 예능',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamingResponse([
        '피의 게임\n말 한마디, 타이밍, 연합과 배신이 핵심입니다.',
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '두뇌 서바이벌 예능 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);
      expect(mockContentDiscoveryService.searchContents).not.toHaveBeenCalled();
    });

    it('확정 후보가 없으면 본문 제목을 TMDB 검색으로 카드 복구하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockMetadataService.hasAnyMetadata.mockResolvedValue(true);
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        contentType: 'tv',
        genres: ['리얼리티', '토크'],
        confidence: 'high',
      });
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);
      mockContentDiscoveryService.searchContents.mockResolvedValue({
        results: [
          {
            id: 156400,
            name: '피의 게임',
            poster_path: '/blood-game.jpg',
          },
        ],
      });
      mockStreamingResponse([
        structuredResponse([
          {
            tmdbId: 156400,
            contentType: 'tv',
            reason: '말 한마디와 타이밍이 핵심입니다.',
          },
        ]),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '멘탈/전략형으로 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(mockContentDiscoveryService.searchContents).not.toHaveBeenCalled();
      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);
    });

    it('서버 후보 밖 추천이 하나라도 있으면 응답 전체를 거부해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 156400,
          contentType: 'tv',
          title: '피의 게임',
          posterUrl: '/blood-game.jpg',
          genres: [{ id: 10764, name: '리얼리티' }],
          voteAverage: 8.1,
          description: '두뇌 서바이벌 예능',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamingResponse([
        structuredResponse([
          { tmdbId: 156400, contentType: 'tv', reason: '추천 이유입니다.' },
          { tmdbId: 999999, contentType: 'tv', reason: '다른 이유입니다.' },
        ]),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '두뇌 예능 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(mockContentDiscoveryService.searchContents).not.toHaveBeenCalled();
      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);
    });

    it('tv 의도에서는 구조화 응답에 movie 후보가 들어와도 추천 카드로 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        contentType: 'tv',
        genres: ['리얼리티'],
        confidence: 'high',
      });
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 801,
          contentType: 'movie',
          title: '더 콜',
          posterUrl: '/the-call.jpg',
          genres: [{ id: 53, name: '스릴러' }],
          voteAverage: 7.0,
          description: '영화',
          similarity: 0.5,
          director: null,
          originCountry: 'US',
          overview: null,
        },
      ]);
      mockStreamingResponse([
        structuredResponse([
          {
            tmdbId: 801,
            contentType: 'movie',
            reason: '제한된 단서 안에서 다음 선택을 계산해야 해요.',
          },
        ]),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '멘탈/전략형으로 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);
    });

    it('서버 확정 후보는 contentType, 포스터, 이전 추천작 조건을 강제해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        contentType: 'tv',
        genres: ['리얼리티'],
        confidence: 'high',
      });
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 801,
          contentType: 'movie',
          title: '더 콜',
          posterUrl: '/the-call.jpg',
          genres: [{ id: 53, name: '스릴러' }],
          voteAverage: 7.0,
          description: '영화',
          similarity: 0.9,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
        {
          contentId: 2,
          tmdbId: 156400,
          contentType: 'tv',
          title: '피의 게임',
          posterUrl: null,
          genres: [{ id: 10764, name: '리얼리티' }],
          voteAverage: 8.1,
          description: '포스터 없는 예능',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
        {
          contentId: 3,
          tmdbId: 156401,
          contentType: 'tv',
          title: '더 지니어스',
          posterUrl: '/genius.jpg',
          genres: [{ id: 10764, name: '리얼리티' }],
          voteAverage: 8.4,
          description: '이전 추천 예능',
          similarity: 0.7,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
        {
          contentId: 4,
          tmdbId: 156402,
          contentType: 'tv',
          title: '대탈출',
          posterUrl: '/escape.jpg',
          genres: [{ id: 10764, name: '리얼리티' }],
          voteAverage: 8.6,
          description: '확정 추천 예능',
          similarity: 0.6,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamingResponse([
        structuredResponse([
          {
            tmdbId: 156402,
            contentType: 'tv',
            reason: '퍼즐과 정보 해석이 좋아요.',
          },
        ]),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await service.sendMessageStream(
        1,
        '두뇌 서바이벌 예능 추천해줘',
        [
          {
            role: 'assistant',
            content: '**더 지니어스** - 이전 추천입니다.',
            recommendations: [
              {
                tmdbId: 156401,
                contentType: 'tv',
                title: '더 지니어스',
              },
            ],
          },
        ],
        emit,
      );

      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(1);
      expect(recEvents[0].data).toEqual({
        recommendations: [
          {
            tmdbId: 156402,
            contentType: 'tv',
            title: '대탈출',
            posterUrl: '/escape.jpg',
          },
        ],
      });
      expect(mockMetadataService.batchCacheByContentIds).toHaveBeenCalledWith([
        4,
      ]);

      const systemMessage = mockStreamCreate.mock.calls[0][0].messages[0];
      const confirmedSection = systemMessage.content.split('## 규칙')[0];
      expect(systemMessage.content).toContain('## 확정 추천 작품');
      expect(confirmedSection).toContain('대탈출');
      expect(confirmedSection).not.toContain('더 콜');
      expect(confirmedSection).not.toContain('더 지니어스');
    });

    it('구조화 응답이 선택한 서버 확정 후보만 최대 5개까지 emit해야 한다', async () => {
      setupEmptyUserContext();
      const candidates: SimilarContent[] = Array.from(
        { length: 6 },
        (_, index): SimilarContent => ({
          contentId: index + 1,
          tmdbId: 2000 + index,
          contentType: 'movie',
          title: `추천작${index + 1}`,
          posterUrl: `/poster-${index + 1}.jpg`,
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '추천 후보',
          similarity: 0.9 - index * 0.05,
          director: null,
          originCountry: 'KR',
          overview: null,
        }),
      );
      mockRecommendationSearchService.searchSimilar.mockResolvedValue(
        candidates,
      );
      mockStreamingResponse([
        structuredResponse(
          candidates.slice(0, 5).map((candidate) => ({
            tmdbId: candidate.tmdbId,
            contentType: candidate.contentType as 'movie' | 'tv',
            reason: `${candidate.title} 추천 이유예요.`,
          })),
        ),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await service.sendMessageStream(1, '영화 추천해줘', [], emit);

      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(1);
      expect(
        (
          recEvents[0].data as { recommendations: { title: string }[] }
        ).recommendations.map((recommendation) => recommendation.title),
      ).toEqual(['추천작1', '추천작2', '추천작3', '추천작4', '추천작5']);
      expect(mockMetadataService.batchCacheByContentIds).toHaveBeenCalledWith([
        1, 2, 3, 4, 5,
      ]);

      const systemMessage = mockStreamCreate.mock.calls[0][0].messages[0];
      const confirmedSection = systemMessage.content.split('## 규칙')[0];
      expect(systemMessage.content).toContain(
        '확정 후보 5개 중 사용자 조건에 맞는 작품만 최대 5개 선택',
      );
      expect(systemMessage.content).not.toContain('반드시 모두 추천');
      expect(confirmedSection).toContain('추천작3');
      expect(confirmedSection).toContain('추천작5');
      expect(confirmedSection).not.toContain('추천작6');
    });

    it('본문 제목 fallback으로 후보 밖 TMDB 검색 결과를 카드로 복구하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockMetadataService.hasAnyMetadata.mockResolvedValue(true);
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        contentType: 'tv',
        genres: ['리얼리티'],
        confidence: 'high',
      });
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);
      mockContentDiscoveryService.searchContents.mockResolvedValue({
        results: [
          {
            id: 999,
            name: '피의 게임 외전',
            poster_path: '/wrong.jpg',
          },
        ],
      });
      mockStreamingResponse([
        structuredResponse([
          {
            tmdbId: 999,
            contentType: 'tv',
            reason: '말 한마디와 타이밍이 핵심입니다.',
          },
        ]),
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '멘탈/전략형으로 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(mockContentDiscoveryService.searchContents).not.toHaveBeenCalled();
      const recEvents = emittedEvents.filter(
        (e) => e.event === 'recommendations',
      );
      expect(recEvents).toHaveLength(0);
    });

    it('구조화 JSON이 chunk 경계에 걸려도 내부 JSON을 노출하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamingResponse([
        '{"message":"추천 ',
        '본문입니다.","recommendations":[],',
        '"followUpQuestion":""}',
      ]);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await service.sendMessageStream(1, '추천해줘', [], emit);

      const text = emittedEvents
        .filter((e) => e.event === 'text')
        .map((e) => (e.data as { content: string }).content)
        .join('');
      expect(text).toBe('추천 본문입니다.');
      expect(text).not.toContain('recommendations');
    });

    it('추천이 없는 일반 답변은 finish_reason 확인 후 한 text 이벤트로 전송해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      const finalResponse = structuredResponse(
        [],
        '일반 답변을 이어서 전송합니다.',
        '다른 질문도 있으세요?',
      );
      mockStreamCreate.mockReturnValueOnce(
        createParsedChatStream([
          {
            content: finalResponse.slice(0, 20),
            parsed: {
              recommendations: [],
              message: '일반 답변을',
            },
          },
          {
            content: finalResponse.slice(20),
            parsed: {
              recommendations: [],
              message: '일반 답변을 이어서 전송합니다.',
              followUpQuestion: '다른 질문도 있으세요?',
            },
          },
        ]),
      );
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(1, '영화 이야기해줘', [], (event, data) =>
        emittedEvents.push({ event, data }),
      );

      expect(emittedEvents.map(({ event }) => event)).toEqual(['text', 'done']);
      expect(
        emittedEvents
          .filter(({ event }) => event === 'text')
          .map(({ data }) => (data as { content: string }).content),
      ).toEqual(['일반 답변을 이어서 전송합니다.\n\n다른 질문도 있으세요?']);
    });

    it('잘못된 JSON은 어떤 본문도 먼저 노출하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamingResponse(['추천 본문입니다.']);

      const emittedEvents: { event: string; data: unknown }[] = [];
      const emit = (event: string, data: unknown) => {
        emittedEvents.push({ event, data });
      };

      await expect(
        service.sendMessageStream(1, '예능 추천해줘', [], emit),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(mockStreamCreate).toHaveBeenCalledTimes(2);
      expect(emittedEvents).toEqual([]);
    });

    it('첫 응답이 후보 밖 ID면 노출 없이 한 번 재생성하고 두 번째 정상 응답만 emit해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: '청춘',
          posterUrl: '/youth.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '청춘 영화',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamCreate
        .mockImplementationOnce(() =>
          createChatStream([
            structuredResponse(
              [
                {
                  tmdbId: 999,
                  contentType: 'movie',
                  reason: '첫 응답의 잘못된 이유입니다.',
                },
              ],
              '',
            ),
          ]),
        )
        .mockImplementationOnce(() =>
          createChatStream([
            structuredResponse(
              [
                {
                  tmdbId: 123,
                  contentType: 'movie',
                  reason: '두 번째 응답의 정상 이유입니다.',
                },
              ],
              '',
            ),
          ]),
        );
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(
        1,
        '청춘 영화 추천해줘',
        [],
        (event, data) => {
          emittedEvents.push({ event, data });
        },
      );

      expect(mockStreamCreate).toHaveBeenCalledTimes(2);
      expect(emittedEvents.map((event) => event.event)).toEqual([
        'text',
        'recommendations',
        'done',
      ]);
      const text = (emittedEvents[0].data as { content: string }).content;
      expect(text).toBe('**청춘** - 두 번째 응답의 정상 이유입니다.');
      expect(text).not.toContain('첫 응답');
    });

    it('부분 응답을 노출한 시도가 최종 검증에 실패하면 reset 후 재시도 응답만 완료해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: '청춘',
          posterUrl: '/youth.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '청춘 영화',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      const firstParsedSnapshot = {
        recommendations: [
          {
            tmdbId: 123,
            contentType: 'movie',
            reason: '첫 시도에서 먼저 보인 이유입니다.',
          },
        ],
        message: '',
      };
      const secondParsedSnapshot = {
        recommendations: [
          {
            tmdbId: 123,
            contentType: 'movie',
            reason: '두 번째 시도의 정상 이유입니다.',
          },
        ],
        message: '',
      };
      mockStreamCreate
        .mockImplementationOnce(() =>
          createParsedChatStream([
            {
              content: structuredResponse(
                [
                  {
                    tmdbId: 999,
                    contentType: 'movie',
                    reason: '최종 스냅샷에서 바뀐 잘못된 이유입니다.',
                  },
                ],
                '',
              ),
              parsed: firstParsedSnapshot,
            },
          ]),
        )
        .mockImplementationOnce(() =>
          createParsedChatStream([
            {
              content: structuredResponse(
                secondParsedSnapshot.recommendations,
                '',
              ),
              parsed: secondParsedSnapshot,
            },
          ]),
        );
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(
        1,
        '청춘 영화 추천해줘',
        [],
        (event, data) => emittedEvents.push({ event, data }),
      );

      expect(emittedEvents.map(({ event }) => event)).toEqual([
        'text',
        'reset',
        'text',
        'recommendations',
        'done',
      ]);
      expect(
        emittedEvents
          .filter(({ event }) => event === 'text')
          .map(({ data }) => (data as { content: string }).content),
      ).toEqual([
        '**청춘** - 첫 시도에서 먼저 보인 이유입니다.',
        '**청춘** - 두 번째 시도의 정상 이유입니다.',
      ]);
    });

    it('두 번째 시도도 부분 출력 뒤 실패하면 reset하고 done 없이 종료해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: '청춘',
          posterUrl: '/youth.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '청춘 영화',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamCreate.mockImplementation(() =>
        createParsedChatStream([
          {
            content: structuredResponse(
              [
                {
                  tmdbId: 999,
                  contentType: 'movie',
                  reason: '후보 밖 최종 답변입니다.',
                },
              ],
              '',
            ),
            parsed: {
              recommendations: [
                {
                  tmdbId: 123,
                  contentType: 'movie',
                  reason: '아직 최종 검증 전인 이유입니다.',
                },
              ],
              message: '',
            },
          },
        ]),
      );
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '영화 이야기해줘', [], (event, data) =>
          emittedEvents.push({ event, data }),
        ),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(emittedEvents.map(({ event }) => event)).toEqual([
        'text',
        'reset',
        'text',
        'reset',
      ]);
      expect(emittedEvents.some(({ event }) => event === 'done')).toBe(false);
    });

    it('finish_reason이 stop이 아니면 부분 본문을 노출하지 않고 완료 처리하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockIncompleteStreamingResponse(['일부 응답입니다.'], 'length');
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '추천해줘', [], (event, data) => {
          emittedEvents.push({ event, data });
        }),
      ).rejects.toThrow('AI 응답이 완성되기 전에 종료되었습니다');

      expect(emittedEvents).toHaveLength(0);
      expect(emittedEvents.some((event) => event.event === 'done')).toBe(false);
    });

    it('content_filter로 끝난 임시 본문은 reset하고 완료 처리하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: '청춘',
          posterUrl: '/youth.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '청춘 영화',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      const filteredReason = '필터로 차단되어야 하는 모델 생성 문장';
      mockStreamCreate.mockImplementation(() =>
        createParsedChatStream(
          [
            {
              content: structuredResponse(
                [
                  {
                    tmdbId: 123,
                    contentType: 'movie',
                    reason: filteredReason,
                  },
                ],
                '',
              ),
              parsed: {
                recommendations: [
                  {
                    tmdbId: 123,
                    contentType: 'movie',
                    reason: filteredReason,
                  },
                ],
                message: '',
              },
            },
          ],
          'content_filter',
        ),
      );
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '청춘 영화 추천해줘', [], (event, data) =>
          emittedEvents.push({ event, data }),
        ),
      ).rejects.toThrow('AI 응답이 완성되기 전에 종료되었습니다');

      const exposedText = emittedEvents
        .filter(({ event }) => event === 'text')
        .map(({ data }) => (data as { content: string }).content)
        .join('');
      expect(exposedText).toBe(
        `**청춘** - ${filteredReason}**청춘** - ${filteredReason}`,
      );
      expect(emittedEvents.map(({ event }) => event)).toEqual([
        'text',
        'reset',
        'text',
        'reset',
      ]);
    });

    it('완성되지 않은 JSON은 검증 전에 어떤 이벤트도 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamingResponse([
        '{"message":"일부 응답입니다.","recommendations":',
      ]);
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '추천해줘', [], (event, data) => {
          emittedEvents.push({ event, data });
        }),
      ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

      expect(emittedEvents).toEqual([]);
    });

    it('finish_reason이 없는 JSON chunk는 검증 전에 어떤 이벤트도 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockIncompleteStreamingResponse(['{"message":"일부 응답'], null);
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '추천해줘', [], (event, data) => {
          emittedEvents.push({ event, data });
        }),
      ).rejects.toThrow('AI 응답이 완성되기 전에 종료되었습니다');

      expect(emittedEvents).toEqual([]);
    });

    it.each([
      '청춘 영화 추천해줘',
      '오늘 액션 영화 보고 싶어',
      '넷플릭스에서 볼만한 영화',
      '더 무서운 거 없어?',
    ])(
      '%s 요청에서 recommendations가 비면 한 번 재생성하고 정상 추천만 emit해야 한다',
      async (content) => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          {
            contentId: 1,
            tmdbId: 123,
            contentType: 'movie',
            title: '청춘',
            posterUrl: '/youth.jpg',
            genres: [{ id: 18, name: '드라마' }],
            voteAverage: 7.5,
            description: '청춘 영화',
            similarity: 0.8,
            director: null,
            originCountry: 'KR',
            overview: null,
          },
        ]);
        mockStreamCreate
          .mockImplementationOnce(() =>
            createChatStream([
              structuredResponse(
                [],
                '청춘 키워드 중심으로 골라봤어요.',
                '원하는 분위기를 더 알려주세요.',
              ),
            ]),
          )
          .mockImplementationOnce(() =>
            createChatStream([
              structuredResponse(
                [
                  {
                    tmdbId: 123,
                    contentType: 'movie',
                    reason: '두 번째 응답의 정상 이유입니다.',
                  },
                ],
                '',
              ),
            ]),
          );

        const emittedEvents: { event: string; data: unknown }[] = [];
        const emit = (event: string, data: unknown) => {
          emittedEvents.push({ event, data });
        };

        await service.sendMessageStream(1, content, [], emit);

        expect(mockStreamCreate).toHaveBeenCalledTimes(2);
        expect(emittedEvents.map((event) => event.event)).toEqual([
          'text',
          'recommendations',
          'done',
        ]);
        expect((emittedEvents[0].data as { content: string }).content).toBe(
          '**청춘** - 두 번째 응답의 정상 이유입니다.',
        );
        expect(
          (emittedEvents[0].data as { content: string }).content,
        ).not.toContain('청춘 키워드 중심');
      },
    );

    it('추천을 원하지 않는 요청은 빈 recommendations를 재생성하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([
        {
          contentId: 1,
          tmdbId: 123,
          contentType: 'movie',
          title: '청춘',
          posterUrl: '/youth.jpg',
          genres: [{ id: 18, name: '드라마' }],
          voteAverage: 7.5,
          description: '청춘 영화',
          similarity: 0.8,
          director: null,
          originCountry: 'KR',
          overview: null,
        },
      ]);
      mockStreamingResponse([
        structuredResponse(
          [],
          '줄거리만 간단히 설명드릴게요.',
          '어느 부분이 궁금하세요?',
        ),
      ]);
      const emittedEvents: { event: string; data: unknown }[] = [];

      await service.sendMessageStream(
        1,
        '영화 추천은 필요 없고 줄거리만 알려줘',
        [],
        (event, data) => {
          emittedEvents.push({ event, data });
        },
      );

      expect(mockStreamCreate).toHaveBeenCalledTimes(1);
      expect(emittedEvents.map((event) => event.event)).toEqual([
        'text',
        'done',
      ]);
      expect((emittedEvents[0].data as { content: string }).content).toBe(
        '줄거리만 간단히 설명드릴게요.\n\n어느 부분이 궁금하세요?',
      );
    });

    it('모델이 안전상 거절하면 재시도하거나 이벤트를 emit하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);
      mockStreamCreate.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          yield {
            choices: [
              {
                delta: { refusal: '처리할 수 없는 요청입니다.' },
                finish_reason: null,
              },
            ],
          };
          yield {
            choices: [{ delta: {}, finish_reason: 'stop' }],
          };
        },
      }));
      const emittedEvents: { event: string; data: unknown }[] = [];

      await expect(
        service.sendMessageStream(1, '위험한 요청', [], (event, data) => {
          emittedEvents.push({ event, data });
        }),
      ).rejects.toThrow(
        '요청하신 내용에는 답변을 제공할 수 없습니다. 다른 조건으로 질문해주세요.',
      );

      expect(mockStreamCreate).toHaveBeenCalledTimes(1);
      expect(emittedEvents).toEqual([]);
    });

    it.each([
      [
        '형식이 깨진 추천',
        JSON.stringify({
          message: '',
          recommendations: [
            { tmdbId: '123', contentType: 'movie', reason: '추천 이유입니다.' },
          ],
          followUpQuestion: '',
        }),
      ],
      [
        '서버 후보 밖 작품',
        structuredResponse([
          { tmdbId: 999, contentType: 'movie', reason: '추천 이유입니다.' },
        ]),
      ],
    ])(
      '%s은 서버 후보 전체 카드로 fallback하지 않아야 한다',
      async (_description, response) => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          {
            contentId: 1,
            tmdbId: 123,
            contentType: 'movie',
            title: '청춘',
            posterUrl: '/youth.jpg',
            genres: [{ id: 18, name: '드라마' }],
            voteAverage: 7.5,
            description: '청춘 영화',
            similarity: 0.8,
            director: null,
            originCountry: 'KR',
            overview: null,
          },
        ]);
        mockStreamingResponse([response]);

        const emittedEvents: { event: string; data: unknown }[] = [];
        await expect(
          service.sendMessageStream(
            1,
            '청춘 영화 추천해줘',
            [],
            (event, data) => {
              emittedEvents.push({ event, data });
            },
          ),
        ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

        expect(emittedEvents).toEqual([]);
        expect(
          mockMetadataService.batchCacheByContentIds,
        ).not.toHaveBeenCalled();
      },
    );

    it('이전 추천작은 history의 recommendations 메타데이터를 우선 사용해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '다른 작품 추천해줘',
        [
          {
            role: 'assistant',
            content: '**청춘** 키워드로 골라봤어요.',
            recommendations: [
              {
                tmdbId: 496243,
                contentType: 'movie',
                title: '기생충',
              },
            ],
          },
        ],
        jest.fn(),
      );

      const createParams = mockStreamCreate.mock.calls[0][0];
      const systemMessage = createParams.messages[0];
      expect(systemMessage.content).toContain('이미 추천한 작품: 기생충');
      expect(systemMessage.content).not.toContain('이미 추천한 작품: 청춘');
    });

    it('content_metadata가 비어있으면 임베딩 검색을 스킵해야 한다', async () => {
      setupEmptyUserContext();
      mockMetadataService.hasAnyMetadata.mockResolvedValue(false);

      await service.sendMessageStream(1, '추천해줘', [], jest.fn());

      expect(mockMetadataService.hasAnyMetadata).toHaveBeenCalled();
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('OPENAI_API_KEY가 없으면 BadRequestException을 던져야 한다', async () => {
      // API 키가 빈 문자열인 새 서비스 인스턴스 생성
      const module: TestingModule = await Test.createTestingModule({
        imports: [OpenAIModule],
        providers: [
          ChatService,
          ChatContextService,
          RecommendationCandidateService,
          ChatResponseStreamService,
          ChatMetrics,
          MetricsRegistry,
          { provide: ContentMetadataService, useValue: mockMetadataService },
          {
            provide: RecommendationSearchService,
            useValue: mockRecommendationSearchService,
          },
          {
            provide: IntentAnalyzerService,
            useValue: mockIntentAnalyzerService,
          },
          {
            provide: ContentDiscoveryService,
            useValue: mockContentDiscoveryService,
          },
          {
            provide: ContentCatalogService,
            useValue: mockContentDiscoveryService,
          },
          {
            provide: getRepositoryToken(Watchlist),
            useValue: mockWatchlistRepo,
          },
          { provide: getRepositoryToken(Review), useValue: mockReviewRepo },
          { provide: getRepositoryToken(User), useValue: mockUserRepo },
          { provide: getRepositoryToken(Content), useValue: mockContentRepo },
          { provide: DataSource, useValue: mockDataSource },
          {
            provide: ConfigService,
            useValue: { get: jest.fn().mockReturnValue('') },
          },
        ],
      })
        .overrideProvider(ConfigService)
        .useValue({ get: jest.fn().mockReturnValue('') })
        .compile();

      const noKeyService = module.get<ChatService>(ChatService);

      await expect(
        noKeyService.sendMessageStream(1, '안녕', [], jest.fn()),
      ).rejects.toThrow(BadRequestException);
    });

    it('stream 생성의 동기 BadRequestException은 재시도나 reset 없이 전파해야 한다', async () => {
      setupEmptyUserContext();
      mockMetadataService.hasAnyMetadata.mockResolvedValue(false);
      const error = new BadRequestException('stream 생성 실패');
      mockStreamCreate.mockImplementation(() => {
        throw error;
      });
      const emit = jest.fn();
      await expect(service.sendMessageStream(1, '안녕', [], emit)).rejects.toBe(
        error,
      );
      expect(mockStreamCreate).toHaveBeenCalledTimes(1);
      expect(emit).not.toHaveBeenCalled();
      expect(mockMetadataService.batchCacheByContentIds).not.toHaveBeenCalled();
    });

    it('OpenAI 구조화 스트림 호출에 response format과 30초 timeout이 전달되어야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      await service.sendMessageStream(1, '추천해줘', [], jest.fn());

      const createParams = mockStreamCreate.mock.calls[0][0];
      expect(createParams).not.toHaveProperty('stream');
      expect(createParams.model).toBe('gpt-6-luna');
      expect(createParams.reasoning_effort).toBe('medium');
      expect(createParams.response_format).toEqual(CHAT_RESPONSE_FORMAT);
      expect(mockStreamCreate.mock.calls[0][1]).toEqual(
        expect.objectContaining({ timeout: 30_000, signal: undefined }),
      );
    });

    it('대화 이력(history)을 포함하여 OpenAI에 전달해야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      const history = [
        { role: 'user' as const, content: '이전 질문' },
        { role: 'assistant' as const, content: '이전 답변' },
      ];

      await service.sendMessageStream(1, '새 질문', history, jest.fn());

      expect(mockStreamCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({ role: 'system' }),
            expect.objectContaining({ role: 'user', content: '이전 질문' }),
            expect.objectContaining({
              role: 'assistant',
              content: '이전 답변',
            }),
            expect.objectContaining({ role: 'user', content: '새 질문' }),
          ]),
        }),
        expect.objectContaining({ timeout: 30_000 }),
      );
    });

    it('OTT 키워드가 있는 메시지는 RecommendationSearchService.searchWithFilters를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        ottProviderNames: ['Netflix'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '볼만한 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '넷플릭스에서 볼만한 영화',
        [],
        jest.fn(),
      );

      expect(mockIntentAnalyzerService.analyzeIntent).toHaveBeenCalled();
      expect(mockIntentAnalyzerService.buildSemanticQuery).toHaveBeenCalled();
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        '볼만한 영화',
        20,
        expect.any(Array),
        expect.objectContaining({ ottProviderNames: ['Netflix'] }),
        undefined,
      );
      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      expect(calledFilters.relaxableFilterKeys).toEqual([]);
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('confidence=low + 신규 유저 메시지는 RecommendationSearchService.searchSimilar를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        confidence: 'low',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '재미있는 영화',
      );
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '재미있는 영화 추천해줘',
        [],
        jest.fn(),
      );

      expect(mockIntentAnalyzerService.analyzeIntent).toHaveBeenCalled();
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).toHaveBeenCalledWith('재미있는 영화', 20, expect.any(Array), undefined);
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).not.toHaveBeenCalled();
    });

    it('analyzeIntent가 국가/인물/연도 의도를 반환하면 RecommendationSearchService.searchWithFilters를 호출해야 한다', async () => {
      setupEmptyUserContext();
      const intentResult: ParsedIntent = {
        ...emptyIntent,
        countries: ['KR'],
        personNames: ['봉준호'],
        dateRange: { from: '2020-01-01', to: null },
        contentType: 'movie',
        confidence: 'high',
      };
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue(intentResult);
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('감독 영화');
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '봉준호 감독의 최신 한국 영화',
        [],
        jest.fn(),
      );

      expect(mockIntentAnalyzerService.buildSemanticQuery).toHaveBeenCalledWith(
        expect.any(String),
        intentResult,
      );
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        '감독 영화',
        20,
        expect.any(Array),
        expect.objectContaining({
          countries: ['KR'],
          personNames: ['봉준호'],
          dateRange: { from: '2020-01-01', to: null },
          contentType: 'movie',
        }),
        undefined,
      );
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('searchWithFilters에 buildSemanticQuery로 정제된 쿼리를 전달해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        ottProviderNames: ['Netflix'],
        countries: ['KR'],
        personNames: ['봉준호'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '사회 풍자 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '넷플릭스에서 봉준호 감독의 한국 사회 풍자 영화',
        [],
        jest.fn(),
      );

      // buildSemanticQuery가 원본 쿼리 + intent로 호출되는지 확인
      expect(mockIntentAnalyzerService.buildSemanticQuery).toHaveBeenCalledWith(
        '넷플릭스에서 봉준호 감독의 한국 사회 풍자 영화',
        expect.objectContaining({
          ottProviderNames: ['Netflix'],
          countries: ['KR'],
          personNames: ['봉준호'],
        }),
      );

      // searchWithFilters에 정제된 쿼리가 전달되는지 확인
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        '사회 풍자 영화',
        20,
        expect.any(Array),
        expect.objectContaining({
          ottProviderNames: ['Netflix'],
          countries: ['KR'],
          personNames: ['봉준호'],
        }),
        undefined,
      );
    });

    it('content_metadata가 없으면 analyzeIntent를 호출하지 않아야 한다', async () => {
      setupEmptyUserContext();
      mockMetadataService.hasAnyMetadata.mockResolvedValue(false);

      await service.sendMessageStream(1, '추천해줘', [], jest.fn());

      expect(mockIntentAnalyzerService.analyzeIntent).not.toHaveBeenCalled();
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('dateRange.to만 있는 의도면 RecommendationSearchService.searchWithFilters를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        dateRange: { from: null, to: '1999-12-31' },
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '90년대 이전 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '90년대 이전 영화', [], jest.fn());

      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        '90년대 이전 영화',
        20,
        expect.any(Array),
        expect.objectContaining({
          dateRange: { from: null, to: '1999-12-31' },
        }),
        undefined,
      );
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('genres 필터가 포함된 복합 의도 시 RecommendationSearchService.searchWithFilters를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        genres: ['공포', '스릴러'],
        contentType: 'movie',
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '무서운 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '호러 스릴러 영화 추천해줘',
        [],
        jest.fn(),
      );

      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        '무서운 영화',
        20,
        expect.any(Array),
        expect.objectContaining({
          genres: ['공포', '스릴러'],
          contentType: 'movie',
        }),
        undefined,
      );
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('confidence=low + 유저 데이터 있음: 유저 선호만으로 RecommendationSearchService.searchWithFilters를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        ...defaultEmptyPreference,
        preferredGenres: ['드라마', '스릴러'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        confidence: 'low',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '잔잔한 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '비 오는 날에 볼 만한 잔잔한 영화',
        [],
        jest.fn(),
      );

      // confidence=low이므로 intent 필터를 스킵하고 유저 선호만 전달
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        expect.any(String),
        20,
        expect.any(Array),
        expect.objectContaining({
          ottProviderNames: ['Netflix'],
          genres: ['드라마', '스릴러'],
          countries: ['KR'],
          relaxableFilterKeys: ['ottProviderNames', 'genres', 'countries'],
        }),
        undefined,
      );
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('필터 있음: 명시적 필터가 유저 선호보다 우선해야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['드라마'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        ottProviderNames: ['Disney Plus'],
        countries: ['US'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '히어로 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '디즈니플러스 미국 히어로 영화',
        [],
        jest.fn(),
      );

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // 명시적 필터가 있는 필드에는 유저 선호가 합쳐지지 않는다
      expect(calledFilters.ottProviderNames).toEqual(['Disney Plus']);
      expect(calledFilters.countries).toEqual(['US']);
      // 명시적 필터가 없는 필드에는 유저 선호가 WHERE 필터로 적용된다
      expect(calledFilters.genres).toEqual(['드라마']);
      expect(calledFilters.relaxableFilterKeys).toEqual(['genres']);
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('명시적 OTT 필터 있음: 유저 장르/국가 선호는 WHERE 필터에 합쳐져야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['드라마', '로맨스'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        ottProviderNames: ['Tving'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '로맨스 영화',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '티빙에서 볼만한 영화', [], jest.fn());

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // 명시적 OTT(Tving)가 유저 구독 OTT(Netflix)를 덮어야 한다
      expect(calledFilters.ottProviderNames).toEqual(['Tving']);
      // 명시적 필터가 없는 장르/국가는 유저 선호가 WHERE 필터로 합쳐져야 한다
      expect(calledFilters.genres).toEqual(['드라마', '로맨스']);
      expect(calledFilters.countries).toEqual(['KR']);
      expect(calledFilters.relaxableFilterKeys).toEqual([
        'genres',
        'countries',
      ]);
    });

    it('confidence=low + 유저 OTT 구독만 있고 장르/국가 선호 없는 경우 OTT 필터만 적용해야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: [],
        preferredCountries: [],
        ottProviderNames: ['wavve'],
        hasData: true,
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        confidence: 'low',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('추천 영화');
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '오늘 볼 영화 추천해줘',
        [],
        jest.fn(),
      );

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // confidence=low이므로 유저 선호만 적용
      expect(calledFilters.ottProviderNames).toEqual(['wavve']);
      expect(calledFilters.genres).toBeUndefined();
      expect(calledFilters.countries).toBeUndefined();
      expect(calledFilters.relaxableFilterKeys).toEqual(['ottProviderNames']);
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('confidence=high이면 의도 필터 우선으로 RecommendationSearchService를 호출해야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['로맨스'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        genres: ['액션', 'SF'],
        countries: ['US'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue(
        '미국 액션 SF',
      );
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '미국 액션 SF 영화 추천해줘',
        [],
        jest.fn(),
      );

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // confidence=high: 의도 필터가 우선, 유저 선호는 빈 필드에만 합산
      expect(calledFilters.genres).toEqual(['액션', 'SF']);
      expect(calledFilters.countries).toEqual(['US']);
      // OTT는 의도에 없으므로 유저 선호 합산
      expect(calledFilters.ottProviderNames).toEqual(['Netflix']);
      expect(calledFilters.relaxableFilterKeys).toEqual(['ottProviderNames']);
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('confidence=low이면 의도 필터를 스킵하고 유저 선호만으로 검색해야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['드라마'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
      });
      // LLM이 장르를 추출했지만 confidence=low인 경우
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        genres: ['액션'],
        confidence: 'low',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('뭐 볼까');
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '뭐 볼까', [], jest.fn());

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // confidence=low: 의도 필터(genres: ['액션'])를 스킵, 유저 선호만 사용
      expect(calledFilters.genres).toEqual(['드라마']);
      expect(calledFilters.countries).toEqual(['KR']);
      expect(calledFilters.ottProviderNames).toEqual(['Netflix']);
      expect(calledFilters.relaxableFilterKeys).toEqual([
        'ottProviderNames',
        'genres',
        'countries',
      ]);
      expect(
        mockRecommendationSearchService.searchSimilar,
      ).not.toHaveBeenCalled();
    });

    it('extractUserPreference가 올바른 인자로 호출되어야 한다', async () => {
      setupEmptyUserContext();
      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      await service.sendMessageStream(1, '추천해줘', [], jest.fn());

      expect(mockExtractUserPreference).toHaveBeenCalledWith(
        expect.objectContaining({
          favorites: expect.any(Array),
          genreStats: expect.any(Array),
          watchedTmdbIds: expect.any(Array),
        }),
        ['netflix'],
        expect.any(Array),
      );
    });

    it('excludeGenres가 searchWithFilters 호출 시 필터에 포함되어야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['드라마'],
        preferredCountries: ['KR'],
        ottProviderNames: ['Netflix'],
        hasData: true,
        excludeGenres: ['공포', '스릴러'],
        excludePersonNames: [],
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('영화 추천');
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '영화 추천해줘', [], jest.fn());

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      expect(calledFilters.excludeGenres).toEqual(['공포', '스릴러']);
    });

    it('명시적 요청 장르와 겹치는 excludeGenres는 필터에서 제외되어야 한다', async () => {
      setupEmptyUserContext();
      mockExtractUserPreference.mockReturnValue({
        ...defaultEmptyPreference,
        preferredGenres: ['드라마'],
        preferredCountries: [],
        ottProviderNames: [],
        hasData: true,
        excludeGenres: ['공포', '스릴러'],
        excludePersonNames: [],
      });
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ...emptyIntent,
        genres: ['공포'],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('공포 영화');
      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '공포 영화 추천해줘', [], jest.fn());

      const calledFilters =
        mockRecommendationSearchService.searchWithFilters.mock.calls[0][3];
      // '공포'는 명시적 요청 장르이므로 excludeGenres에서 제거
      expect(calledFilters.genres).toEqual(['공포']);
      expect(calledFilters.excludeGenres).toEqual(['스릴러']);
    });

    describe('응답 시간 계측', () => {
      const candidate: SimilarContent = {
        contentId: 1,
        tmdbId: 496243,
        contentType: 'movie',
        title: '기생충',
        posterUrl: '/poster.jpg',
        genres: [{ id: 18, name: '드라마' }],
        voteAverage: 8.6,
        description: '어두운 스릴러',
        similarity: 0.95,
        director: '봉준호',
        originCountry: 'KR',
        overview: null,
      };
      const validAnswer = structuredResponse(
        [{ tmdbId: 496243, contentType: 'movie', reason: '걸작입니다.' }],
        '추천해 드릴게요!',
      );
      const sampleValues = async () =>
        Object.fromEntries(
          (await metricsRegistry.registry.metrics())
            .split('\n')
            .filter((line) => line && !line.startsWith('#'))
            .map((line) => {
              const separator = line.lastIndexOf(' ');
              return [
                line.slice(0, separator),
                Number(line.slice(separator + 1)),
              ];
            }),
        ) as Record<string, number | undefined>;
      const stageCount = (
        values: Record<string, number | undefined>,
        stage: string,
      ) =>
        values[`filmott_chat_stage_duration_seconds_count{stage="${stage}"}`];
      const requestCount = (
        values: Record<string, number | undefined>,
        outcome: string,
      ) =>
        values[
          `filmott_chat_request_duration_seconds_count{outcome="${outcome}"}`
        ];

      it('완료된 요청은 네 단계와 첫 글자, 완료 시간을 한 번씩 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        // 본문 조각이 여러 번 나가도 첫 글자는 한 번만 기록한다.
        mockStreamingResponse([
          validAnswer.slice(0, 40),
          validAnswer.slice(40, 90),
          validAnswer.slice(90),
        ]);
        const events: string[] = [];

        await service.sendMessageStream(1, '추천해줘', [], (event) =>
          events.push(event),
        );

        expect(events.filter((event) => event === 'text').length).toBe(
          events.length - 2,
        );
        expect(events.slice(-2)).toEqual(['recommendations', 'done']);
        const values = await sampleValues();
        for (const stage of ['context', 'intent', 'search', 'answer']) {
          expect(stageCount(values, stage)).toBe(1);
        }
        // 참조 작품이 없으면 참조 임베딩 단계는 기록하지 않는다.
        expect(stageCount(values, 'reference')).toBe(0);
        expect(values.filmott_chat_first_text_seconds_count).toBe(1);
        expect(values.filmott_chat_answer_first_text_seconds_count).toBe(1);
        expect(requestCount(values, 'completed')).toBe(1);
        expect(requestCount(values, 'failed')).toBe(0);
        expect(requestCount(values, 'aborted')).toBe(0);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
        expect(values.filmott_chat_answer_retries_total).toBe(0);
      });

      it('검색이 실패하면 실패로 끝내고 끝나지 않은 단계 시간은 남기지 않아야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockRejectedValue(
          new Error('search failed'),
        );
        let inFlightDuringSearch: number | undefined;
        mockRecommendationSearchService.searchSimilar.mockImplementationOnce(
          async () => {
            inFlightDuringSearch = (await sampleValues())
              .filmott_chat_requests_in_flight;
            throw new Error('search failed');
          },
        );

        await expect(
          service.sendMessageStream(1, '추천해줘', [], jest.fn()),
        ).rejects.toThrow('search failed');

        expect(inFlightDuringSearch).toBe(1);
        const values = await sampleValues();
        expect(stageCount(values, 'context')).toBe(1);
        expect(stageCount(values, 'intent')).toBe(1);
        expect(stageCount(values, 'search')).toBe(0);
        expect(stageCount(values, 'answer')).toBe(0);
        expect(values.filmott_chat_first_text_seconds_count).toBe(0);
        expect(requestCount(values, 'failed')).toBe(1);
        expect(requestCount(values, 'completed')).toBe(0);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
      });

      it('의도 분석 중 연결이 끊기면 중단으로 끝내고 그 단계 시간은 남기지 않아야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        mockIntentAnalyzerService.analyzeIntent.mockImplementationOnce(() => {
          controller.abort();
          return Promise.resolve({ ...emptyIntent });
        });

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          jest.fn(),
          controller.signal,
        );

        const values = await sampleValues();
        expect(stageCount(values, 'context')).toBe(1);
        expect(stageCount(values, 'intent')).toBe(0);
        expect(requestCount(values, 'aborted')).toBe(1);
        expect(requestCount(values, 'completed')).toBe(0);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
      });

      it('연결이 끊긴 뒤에도 처리 중인 요청을 세고 처리가 끝나면 줄이며 끊긴 뒤 처리 시간을 남겨야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        let disconnectedDuringIntent: number | undefined;
        mockIntentAnalyzerService.analyzeIntent.mockImplementationOnce(
          async () => {
            controller.abort();
            // 끊긴 뒤에도 의도 분석이 끝나기 전까지는 처리 중이다.
            disconnectedDuringIntent = (await sampleValues())
              .filmott_chat_disconnected_requests_in_flight;
            return { ...emptyIntent };
          },
        );

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          jest.fn(),
          controller.signal,
        );

        expect(disconnectedDuringIntent).toBe(1);
        const values = await sampleValues();
        expect(values.filmott_chat_disconnected_requests_in_flight).toBe(0);
        expect(values.filmott_chat_disconnect_drain_seconds_count).toBe(1);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
      });

      it('처리가 실패로 끝나도 끊긴 뒤 처리 중 수를 줄여야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        mockRecommendationSearchService.searchSimilar.mockImplementationOnce(
          () => {
            controller.abort();
            return Promise.reject(new Error('search failed'));
          },
        );

        await expect(
          service.sendMessageStream(
            1,
            '추천해줘',
            [],
            jest.fn(),
            controller.signal,
          ),
        ).rejects.toThrow('search failed');

        const values = await sampleValues();
        expect(values.filmott_chat_disconnected_requests_in_flight).toBe(0);
        expect(values.filmott_chat_disconnect_drain_seconds_count).toBe(1);
      });

      it('처리가 끝난 뒤 닫힌 정상 연결은 끊긴 요청으로 세지 않아야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamingResponse([validAnswer]);
        const controller = new AbortController();

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          jest.fn(),
          controller.signal,
        );
        // 응답을 끝내면 Express가 close를 보내 abort된다.
        controller.abort();

        const values = await sampleValues();
        expect(requestCount(values, 'completed')).toBe(1);
        expect(values.filmott_chat_disconnected_requests_in_flight).toBe(0);
        expect(values.filmott_chat_disconnect_drain_seconds_count).toBe(0);
      });

      it('답변 스트림이 중단 오류를 던져도 실패가 아닌 중단으로 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        const controller = new AbortController();
        mockStreamCreate.mockImplementationOnce(() => {
          controller.abort();
          throw new Error('Request was aborted.');
        });

        await service
          .sendMessageStream(1, '추천해줘', [], jest.fn(), controller.signal)
          .catch(() => undefined);

        const values = await sampleValues();
        expect(requestCount(values, 'aborted')).toBe(1);
        expect(requestCount(values, 'failed')).toBe(0);
        expect(stageCount(values, 'answer')).toBe(0);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
      });

      it('답변을 다시 생성하면 재생성 횟수를 세고 답변 단계는 한 번만 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamCreate
          .mockImplementationOnce(() =>
            createChatStream([
              structuredResponse(
                [{ tmdbId: 999, contentType: 'movie', reason: '후보 밖' }],
                '',
              ),
            ]),
          )
          .mockImplementationOnce(() => createChatStream([validAnswer]));
        const events: string[] = [];

        await service.sendMessageStream(1, '추천해줘', [], (event) =>
          events.push(event),
        );

        expect(events.at(-1)).toBe('done');
        const values = await sampleValues();
        expect(values.filmott_chat_answer_retries_total).toBe(1);
        expect(stageCount(values, 'answer')).toBe(1);
        expect(values.filmott_chat_first_text_seconds_count).toBe(1);
        expect(requestCount(values, 'completed')).toBe(1);
      });

      describe('재생성 뒤 첫 글자', () => {
        const youth: SimilarContent = {
          ...candidate,
          tmdbId: 123,
          title: '청춘',
        };
        // 후보 밖 최종 답변이라 검증에 실패하지만, 부분 snapshot은 화면에 먼저 나간다.
        const partialThenInvalid = (secondsUntilText: number) => () => {
          now += secondsUntilText * 1000;
          return createParsedChatStream([
            {
              content: structuredResponse(
                [{ tmdbId: 999, contentType: 'movie', reason: '후보 밖' }],
                '',
              ),
              parsed: {
                recommendations: [
                  {
                    tmdbId: 123,
                    contentType: 'movie',
                    reason: '지워질 이유입니다.',
                  },
                ],
                message: '',
              },
            },
          ]);
        };
        const valid = (secondsUntilText: number) => () => {
          now += secondsUntilText * 1000;
          const recommendations = [
            { tmdbId: 123, contentType: 'movie' as const, reason: '남는 이유' },
          ];
          return createParsedChatStream([
            {
              content: structuredResponse(recommendations, ''),
              parsed: { recommendations, message: '' },
            },
          ]);
        };
        let now: number;

        beforeEach(() => {
          now = 50_000;
          jest.spyOn(performance, 'now').mockImplementation(() => now);
          setupEmptyUserContext();
          mockRecommendationSearchService.searchSimilar.mockResolvedValue([
            youth,
          ]);
        });
        afterEach(() => jest.restoreAllMocks());

        it('지워진 1차 본문이 아닌 최종 답변의 첫 본문 기준으로 한 번만 기록해야 한다', async () => {
          mockStreamCreate
            .mockImplementationOnce(partialThenInvalid(3))
            .mockImplementationOnce(valid(4));
          const events: string[] = [];

          await service.sendMessageStream(
            1,
            '청춘 영화 추천해줘',
            [],
            (event) => events.push(event),
          );

          expect(events).toEqual([
            'text',
            'reset',
            'text',
            'recommendations',
            'done',
          ]);
          const values = await sampleValues();
          // 요청 시작부터 7초(1차 3초 + 2차 4초), 재생성 호출 시작부터 4초.
          expect(values.filmott_chat_first_text_seconds_sum).toBe(7);
          expect(values.filmott_chat_first_text_seconds_count).toBe(1);
          expect(values.filmott_chat_answer_first_text_seconds_sum).toBe(4);
          expect(values.filmott_chat_answer_first_text_seconds_count).toBe(1);
          expect(values.filmott_chat_answer_retries_total).toBe(1);
        });

        it('재생성도 실패해 본문이 모두 지워지면 첫 글자 시간을 남기지 않아야 한다', async () => {
          mockStreamCreate
            .mockImplementationOnce(partialThenInvalid(3))
            .mockImplementationOnce(partialThenInvalid(4));
          const events: string[] = [];

          await expect(
            service.sendMessageStream(1, '청춘 영화 이야기해줘', [], (event) =>
              events.push(event),
            ),
          ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');

          expect(events).toEqual(['text', 'reset', 'text', 'reset']);
          const values = await sampleValues();
          expect(values.filmott_chat_first_text_seconds_count).toBe(0);
          expect(values.filmott_chat_answer_first_text_seconds_count).toBe(0);
          expect(requestCount(values, 'failed')).toBe(1);
          expect(
            values[
              'filmott_chat_request_duration_seconds_sum{outcome="failed"}'
            ],
          ).toBe(7);
        });
      });

      it('참조 작품이 있으면 참조 임베딩과 후보 검색을 나눠 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
          ...emptyIntent,
          referenceTitles: ['기생충'],
        });
        jest
          .spyOn(recommendationCandidateService, 'resolveReferenceEmbedding')
          .mockResolvedValue(null);
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamingResponse([validAnswer]);

        await service.sendMessageStream(1, '기생충 같은 영화', [], jest.fn());

        const values = await sampleValues();
        expect(stageCount(values, 'reference')).toBe(1);
        expect(stageCount(values, 'search')).toBe(1);
        expect(requestCount(values, 'completed')).toBe(1);
      });

      it('done을 보낸 직후 연결이 끊겨도 완료로 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamingResponse([validAnswer]);
        const controller = new AbortController();
        const events: string[] = [];

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          (event) => {
            events.push(event);
            if (event === 'done') controller.abort();
          },
          controller.signal,
        );

        expect(events.at(-1)).toBe('done');
        const values = await sampleValues();
        expect(requestCount(values, 'completed')).toBe(1);
        expect(requestCount(values, 'aborted')).toBe(0);
      });

      it('답변 중 연결이 끊겨 done을 보내지 못하면 중단으로 기록해야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamingResponse([
          validAnswer.slice(0, 60),
          validAnswer.slice(60),
        ]);
        const controller = new AbortController();
        const events: string[] = [];

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          (event) => {
            events.push(event);
            if (event === 'text') controller.abort();
          },
          controller.signal,
        );

        expect(events).not.toContain('done');
        const values = await sampleValues();
        expect(requestCount(values, 'aborted')).toBe(1);
        // 화면에 본문이 나갔어도 끝나지 않은 답변은 첫 글자 시간으로 남기지 않는다.
        expect(values.filmott_chat_first_text_seconds_count).toBe(0);
        expect(requestCount(values, 'completed')).toBe(0);
        expect(stageCount(values, 'answer')).toBe(0);
      });

      it('지표 기록이 실패해도 채팅 응답은 그대로 끝나야 한다', async () => {
        setupEmptyUserContext();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          candidate,
        ]);
        mockStreamingResponse([validAnswer]);
        const metric = (name: string) =>
          metricsRegistry.registry.getSingleMetric(name);
        const observe = jest
          .spyOn(
            metric('filmott_chat_request_duration_seconds') as Histogram,
            'observe',
          )
          .mockImplementation(() => {
            throw new TypeError('broken histogram');
          });
        const inc = jest
          .spyOn(metric('filmott_chat_requests_in_flight') as Gauge, 'inc')
          .mockImplementation(() => {
            throw new TypeError('broken gauge');
          });
        const firstTextObserve = jest
          .spyOn(
            metric('filmott_chat_first_text_seconds') as Histogram,
            'observe',
          )
          .mockImplementation(() => {
            throw new TypeError('broken histogram');
          });
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const events: string[] = [];
        let brokenCalls: number[] = [];

        try {
          await service.sendMessageStream(1, '추천해줘', [], (event) =>
            events.push(event),
          );
        } finally {
          // mockRestore가 호출 기록을 지우므로 먼저 남긴다.
          brokenCalls = [observe, inc, firstTextObserve].map(
            (spy) => spy.mock.calls.length,
          );
          observe.mockRestore();
          inc.mockRestore();
          firstTextObserve.mockRestore();
        }

        expect(brokenCalls).toEqual([1, 1, 1]);
        expect(warn).toHaveBeenCalledTimes(3);
        warn.mockRestore();
        expect(events[0]).toBe('text');
        expect(events.slice(-2)).toEqual(['recommendations', 'done']);
        // 늘리지 못한 처리 중 요청 수를 줄이지 않아야 한다.
        expect((await sampleValues()).filmott_chat_requests_in_flight).toBe(0);
      });

      it('AI 기능이 꺼져 있으면 요청으로 세지 않아야 한다', async () => {
        jest
          .spyOn(ChatResponseStreamService.prototype, 'isAvailable')
          .mockReturnValueOnce(false);

        await expect(
          service.sendMessageStream(1, '추천해줘', [], jest.fn()),
        ).rejects.toThrow('비활성화');

        const values = await sampleValues();
        expect(requestCount(values, 'failed')).toBe(0);
        expect(values.filmott_chat_requests_in_flight).toBe(0);
      });
    });

    describe('전처리 cancellation', () => {
      it('이미 중단된 요청은 어떤 전처리도 시작하지 않아야 한다', async () => {
        const controller = new AbortController();
        controller.abort();
        const emit = jest.fn();

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          emit,
          controller.signal,
        );

        expect(mockUserRepo.findOne).not.toHaveBeenCalled();
        expect(mockMetadataService.hasAnyMetadata).not.toHaveBeenCalled();
        expect(mockStreamCreate).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
      });

      it('사용자 컨텍스트 TypeORM 작업 중 중단되면 다음 phase로 진행하지 않아야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        mockUserRepo.findOne.mockImplementation(async () => {
          controller.abort();
          return { id: 1, subscribedOtts: [] };
        });

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          jest.fn(),
          controller.signal,
        );

        expect(mockMetadataService.hasAnyMetadata).not.toHaveBeenCalled();
        expect(mockIntentAnalyzerService.analyzeIntent).not.toHaveBeenCalled();
        expect(mockStreamCreate).not.toHaveBeenCalled();
      });

      it('signal을 intent와 검색 경계에 전달하고 검색 완료 후 중단되면 응답 생성을 시작하지 않아야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        const resolveReferenceSpy = jest.spyOn(
          recommendationCandidateService,
          'resolveReferenceEmbedding',
        );
        mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
          ...emptyIntent,
          contentType: 'movie',
          confidence: 'high',
        });
        mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('영화');
        mockRecommendationSearchService.searchWithFilters.mockImplementation(
          async () => {
            controller.abort();
            return [];
          },
        );

        await service.sendMessageStream(
          1,
          '영화 추천해줘',
          [],
          jest.fn(),
          controller.signal,
        );

        expect(mockIntentAnalyzerService.analyzeIntent).toHaveBeenCalledWith(
          '영화 추천해줘',
          [],
          controller.signal,
        );
        expect(resolveReferenceSpy).toHaveBeenCalledWith([], controller.signal);
        expect(
          mockRecommendationSearchService.searchWithFilters,
        ).toHaveBeenCalledWith(
          '영화',
          20,
          [],
          expect.objectContaining({ contentType: 'movie' }),
          undefined,
          controller.signal,
        );
        expect(mockStreamCreate).not.toHaveBeenCalled();
      });

      it('참조 작품 DB 조회 완료 후 중단되면 TMDB와 검색 phase를 시작하지 않아야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
          ...emptyIntent,
          referenceTitles: ['기생충'],
          contentType: 'movie',
          confidence: 'high',
        });
        mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('');
        mockDataSource.query.mockImplementation(async () => {
          controller.abort();
          return [];
        });

        await service.sendMessageStream(
          1,
          '기생충 같은 영화',
          [],
          jest.fn(),
          controller.signal,
        );

        expect(
          mockContentDiscoveryService.searchContents,
        ).not.toHaveBeenCalled();
        expect(
          mockRecommendationSearchService.searchWithFilters,
        ).not.toHaveBeenCalled();
        expect(
          mockRecommendationSearchService.searchSimilar,
        ).not.toHaveBeenCalled();
        expect(mockStreamCreate).not.toHaveBeenCalled();
      });

      it('recommendations emit 중 중단되면 metadata background와 done을 시작하지 않아야 한다', async () => {
        setupEmptyUserContext();
        const controller = new AbortController();
        mockRecommendationSearchService.searchSimilar.mockResolvedValue([
          {
            contentId: 1,
            tmdbId: 123,
            contentType: 'movie',
            title: '추천작',
            posterUrl: '/poster.jpg',
            genres: [],
            voteAverage: 8,
            description: '추천작 설명',
            similarity: 0.9,
            director: null,
            originCountry: 'KR',
            overview: null,
          },
        ]);
        mockStreamingResponse([
          structuredResponse([
            {
              tmdbId: 123,
              contentType: 'movie',
              reason: '잘 맞아요.',
            },
          ]),
        ]);
        const emittedEvents: string[] = [];

        await service.sendMessageStream(
          1,
          '추천해줘',
          [],
          (event) => {
            emittedEvents.push(event);
            if (event === 'recommendations') controller.abort();
          },
          controller.signal,
        );

        expect(emittedEvents).toContain('recommendations');
        expect(emittedEvents).not.toContain('done');
        expect(
          mockMetadataService.batchCacheByContentIds,
        ).not.toHaveBeenCalled();
      });
    });
  });

  describe('resolveReferenceEmbedding 통합', () => {
    it('TMDB가 응답하지 않으면 정해진 시간까지만 기다리고 남은 제목은 DB에서만 찾아야 한다', async () => {
      const budget = new AbortController();
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(budget.signal);
      const user = new AbortController();
      mockDataSource.query.mockResolvedValue([]);
      mockContentDiscoveryService.searchContents.mockImplementation(
        (_title: string, _type: string, _page: number, signal: AbortSignal) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('끊김')));
          }),
      );
      try {
        const lookup = recommendationCandidateService.resolveReferenceEmbedding(
          ['첫 작품', '둘째 작품', '셋째 작품'],
          user.signal,
        );
        await new Promise((resolve) => setImmediate(resolve));
        budget.abort();

        await expect(lookup).resolves.toBeNull();
        expect(timeout).toHaveBeenCalledTimes(1);
        expect(timeout).toHaveBeenCalledWith(5_000);
        // 첫 제목의 영화·TV 검색 두 번뿐이고, DB 조회는 세 제목 모두 한다.
        expect(
          mockContentDiscoveryService.searchContents,
        ).toHaveBeenCalledTimes(2);
        const titles = mockDataSource.query.mock.calls.map((call) =>
          JSON.stringify(call),
        );
        for (const title of ['첫', '둘째', '셋째'])
          expect(titles.some((call) => call.includes(title))).toBe(true);
        expect(user.signal.aborted).toBe(false);
        expect(
          warn.mock.calls.filter(([line]) => String(line).includes('5000ms')),
        ).toHaveLength(1);
      } finally {
        warn.mockRestore();
        timeout.mockRestore();
        mockContentDiscoveryService.searchContents.mockReset();
      }
    });

    const setupForReferenceTest = () => {
      const emptyQb = {
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      mockReviewRepo.createQueryBuilder.mockReturnValue(emptyQb);
      mockWatchlistRepo.createQueryBuilder.mockReturnValue(emptyQb);
      mockUserRepo.findOne.mockResolvedValue({ id: 1, subscribedOtts: [] });
      mockMetadataService.hasAnyMetadata.mockResolvedValue(true);
      mockExtractUserPreference.mockReturnValue({
        preferredGenres: [],
        preferredCountries: [],
        ottProviderNames: [],
        hasData: false,
        excludeGenres: [],
        excludePersonNames: [],
      });
    };

    it('referenceTitles가 있으면 DB에서 임베딩을 조회하고 searchWithFilters에 전달해야 한다', async () => {
      setupForReferenceTest();

      const fakeEmbedding = [0.1, 0.2, 0.3];
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ottProviderNames: [],
        countries: [],
        excludeCountries: [],
        personNames: [],
        referenceTitles: ['기생충'],
        dateRange: null,
        contentType: 'movie',
        genres: [],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('');

      // DB에서 임베딩 찾음
      mockDataSource.query.mockResolvedValue([
        {
          content_id: 1,
          tmdb_id: 496243,
          embedding: JSON.stringify(fakeEmbedding),
        },
      ]);

      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(1, '기생충 같은 영화', [], jest.fn());

      // ILIKE 쿼리 호출 확인
      expect(mockDataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('ILIKE'),
        ['기생충'],
      );
      expect(mockStatementTimeoutQuery).toHaveBeenCalledWith(
        expect.stringContaining("set_config('statement_timeout'"),
        ['5000ms'],
      );

      // precomputedEmbedding이 searchWithFilters에 전달됨
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        expect.any(String),
        20,
        expect.any(Array),
        expect.any(Object),
        fakeEmbedding,
      );
    });

    it('DB에서 못 찾으면 TMDB fallback으로 임베딩을 생성해야 한다', async () => {
      setupForReferenceTest();
      const controller = new AbortController();

      const fakeEmbedding = [0.4, 0.5, 0.6];
      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ottProviderNames: [],
        countries: [],
        excludeCountries: [],
        personNames: [],
        referenceTitles: ['영야성하'],
        dateRange: null,
        contentType: 'tv',
        genres: [],
        confidence: 'high',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('');

      // DB에서 못 찾음
      mockDataSource.query.mockResolvedValue([]);

      // TMDB 검색 성공
      mockContentDiscoveryService.searchContents
        .mockResolvedValueOnce({ results: [] }) // movie 검색 실패
        .mockResolvedValueOnce({ results: [{ id: 12345 }] }); // tv 검색 성공

      mockContentDiscoveryService.findOrFetchByTmdbId.mockResolvedValue({
        id: 100,
        tmdbId: 12345,
      });
      mockMetadataService.cacheContentMetadata.mockResolvedValue({
        embedding: JSON.stringify(fakeEmbedding),
      });

      mockRecommendationSearchService.searchWithFilters.mockResolvedValue([]);

      await service.sendMessageStream(
        1,
        '영야성하 같은 드라마',
        [],
        jest.fn(),
        controller.signal,
      );

      // TMDB 검색 호출 확인
      expect(mockContentDiscoveryService.searchContents).toHaveBeenCalledWith(
        '영야성하',
        'movie',
        1,
        expect.any(AbortSignal),
      );
      expect(mockContentDiscoveryService.searchContents).toHaveBeenCalledWith(
        '영야성하',
        'tv',
        1,
        expect.any(AbortSignal),
      );

      // findOrFetchByTmdbId + cacheContentMetadata 호출 확인
      expect(
        mockContentDiscoveryService.findOrFetchByTmdbId,
      ).toHaveBeenCalledWith(12345, 'tv', expect.any(AbortSignal));
      // 사용자가 끊으면 TMDB 조회에 넘긴 signal도 끊긴다.
      const [, , , lookupSignal] = mockContentDiscoveryService.searchContents
        .mock.calls[0] as [string, string, number, AbortSignal];
      expect(lookupSignal.aborted).toBe(false);
      controller.abort();
      expect(lookupSignal.aborted).toBe(true);
      expect(mockMetadataService.cacheContentMetadata).toHaveBeenCalledWith(
        100,
        false,
        controller.signal,
      );

      // precomputedEmbedding 전달 확인
      expect(
        mockRecommendationSearchService.searchWithFilters,
      ).toHaveBeenCalledWith(
        expect.any(String),
        20,
        expect.any(Array),
        expect.any(Object),
        fakeEmbedding,
        controller.signal,
      );
      expect(mockStreamCreate).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it('참조 작품의 tmdbId가 제외 목록에 포함되어야 한다', async () => {
      setupForReferenceTest();

      mockIntentAnalyzerService.analyzeIntent.mockResolvedValue({
        ottProviderNames: [],
        countries: [],
        excludeCountries: [],
        personNames: [],
        referenceTitles: ['기생충'],
        dateRange: null,
        contentType: null,
        genres: [],
        confidence: 'low',
      });
      mockIntentAnalyzerService.buildSemanticQuery.mockReturnValue('');

      mockDataSource.query.mockResolvedValue([
        { content_id: 1, tmdb_id: 496243, embedding: JSON.stringify([0.1]) },
      ]);

      mockRecommendationSearchService.searchSimilar.mockResolvedValue([]);

      await service.sendMessageStream(1, '기생충 같은 영화', [], jest.fn());

      // searchSimilar의 excludeTmdbIds에 496243이 포함되어야 함
      const excludeArg = mockRecommendationSearchService.searchSimilar.mock
        .calls[0][2] as number[];
      expect(excludeArg).toContain(496243);
    });
  });
});
