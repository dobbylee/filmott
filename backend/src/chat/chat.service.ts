import { buildFiltersFromIntent } from './intent-filter.mapper';
import { Injectable, BadRequestException } from '@nestjs/common';
import { ContentMetadataService } from '../recommendation/content-metadata.service';
import { RecommendationSearchService } from '../recommendation/recommendation-search.service';
import type { SimilarContent } from '../recommendation/recommendation.types';
import {
  ContentSearchFilters,
  type RelaxableFilterKey,
} from '../recommendation/recommendation-search.types';
import { buildSystemPrompt } from './prompts/system-prompt';
import { OTT_PROVIDERS } from '../common/ott-providers';
import {
  extractUserPreference,
  enrichQueryWithPreference,
} from './user-preference';
import { IntentAnalyzerService, ParsedIntent } from './intent-analyzer';
import { ChatHistoryMessageDto } from './dto/send-message.dto';
import {
  extractPreviouslyRecommendedTitles,
  parseStructuredChatResponse,
} from './structured-chat-response';
import { StructuredChatStreamAccumulator } from './structured-chat-stream';
import { ChatContextService } from './chat-context.service';
import { RecommendationCandidateService } from '../recommendation/recommendation-candidate.service';
import type { RecommendationRerankContext } from '../recommendation/recommendation.types';
import {
  ChatFirstOutputTimeoutError,
  ChatResponseStreamService,
} from './chat-response-stream.service';
import { ChatMetrics, type ChatRequestTimer } from './chat-metrics';

const OPENAI_CHAT_MAX_ATTEMPTS = 2;
// 정상 호출은 2~4초에 출력을 시작한다. 드물게 20초를 넘기는 호출을 끊고 다시 부른다.
const OPENAI_CHAT_FIRST_OUTPUT_TIMEOUT_MS = 10_000;
const STRUCTURED_RESPONSE_RETRY_INSTRUCTION = `

## 응답 재생성
직전 응답은 JSON 형식 또는 확정 후보 ID 계약을 위반했습니다. 이번에는 schema를 정확히 지키고 recommendations에는 위 확정 후보 목록의 tmdbId와 contentType 조합만 사용하세요.`;

function isExplicitRecommendationRequest(content: string): boolean {
  if (
    /보고\s*싶지\s*않|추천(?:은|이)?\s*(?:필요\s*없|하지\s*마|말고)|추천\s*말고/.test(
      content,
    )
  ) {
    return false;
  }

  return /추천|골라|보고\s*싶|볼\s*만한|볼거리|뭐\s*(?:볼|봐)|볼까|(?:더|다른).*(?:거|작품).*(?:없어|있어|줘)/.test(
    content,
  );
}

type SseEmitter = (event: string, data: unknown) => void;

@Injectable()
export class ChatService {
  constructor(
    private readonly metadataService: ContentMetadataService,
    private readonly recommendationSearchService: RecommendationSearchService,
    private readonly intentAnalyzer: IntentAnalyzerService,
    private readonly chatContextService: ChatContextService,
    private readonly recommendationCandidateService: RecommendationCandidateService,
    private readonly chatResponseStreamService: ChatResponseStreamService,
    private readonly chatMetrics: ChatMetrics,
  ) {}

  async sendMessageStream(
    userId: number | null,
    content: string,
    history: ChatHistoryMessageDto[],
    emit: SseEmitter,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;

    if (!this.chatResponseStreamService.isAvailable()) {
      throw new BadRequestException('AI 추천 기능이 현재 비활성화 상태입니다.');
    }

    // 완료는 done을 실제로 보낸 요청만이다. 중단 뒤 throw된 오류는 실패가 아닌 중단이다.
    const timer = this.chatMetrics.startRequest();
    const onAbort = () => timer.markDisconnected();
    signal?.addEventListener('abort', onAbort, { once: true });
    let doneSent = false;
    const timedEmit: SseEmitter = (event, data) => {
      if (!signal?.aborted) {
        if (event === 'text') timer.markText();
        if (event === 'reset') timer.resetText();
        if (event === 'done') doneSent = true;
      }
      emit(event, data);
    };
    try {
      await this.streamMessage(
        userId,
        content,
        history,
        timedEmit,
        signal,
        timer,
      );
    } catch (error) {
      timer.finish(signal?.aborted ? 'aborted' : 'failed');
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    timer.finish(
      doneSent ? 'completed' : signal?.aborted ? 'aborted' : 'failed',
    );
  }

  private async streamMessage(
    userId: number | null,
    content: string,
    history: ChatHistoryMessageDto[],
    emit: SseEmitter,
    signal: AbortSignal | undefined,
    timer: ChatRequestTimer,
  ): Promise<void> {
    const signalArgs: [] | [AbortSignal] = signal ? [signal] : [];

    const endContextStage = timer.startStage('context');
    const { userContext, subscribedOtts } =
      await this.chatContextService.buildChatContext(userId);
    if (signal?.aborted) return;

    const hasMetadata = await this.metadataService.hasAnyMetadata();
    if (signal?.aborted) return;
    endContextStage();
    let similarContents: SimilarContent[] = [];
    let intent: ParsedIntent = {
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
    let candidateRerankContext: RecommendationRerankContext = {};

    if (hasMetadata) {
      const userMessages = (history || [])
        .filter((msg) => msg.role === 'user')
        .map((msg) => msg.content);
      userMessages.push(content);
      const searchQuery = userMessages.join(' ');

      const endIntentStage = timer.startStage('intent');
      intent = await this.intentAnalyzer.analyzeIntent(
        content,
        history,
        ...signalArgs,
      );
      if (signal?.aborted) return;
      endIntentStage();

      const filters = buildFiltersFromIntent(intent);

      const semanticQuery = this.intentAnalyzer.buildSemanticQuery(
        searchQuery,
        intent,
      );

      // 참조 작품이 없으면 바로 끝나므로 시간을 남기지 않는다.
      const endReferenceStage =
        intent.referenceTitles.length > 0
          ? timer.startStage('reference')
          : undefined;
      const referenceResult =
        await this.recommendationCandidateService.resolveReferenceEmbedding(
          intent.referenceTitles,
          ...signalArgs,
        );
      if (signal?.aborted) return;
      endReferenceStage?.();
      const endSearchStage = timer.startStage('search');
      const referenceEmbedding = referenceResult?.embedding ?? null;
      const referenceExcludeTmdbIds = referenceResult?.tmdbId
        ? [...userContext.watchedTmdbIds, referenceResult.tmdbId]
        : userContext.watchedTmdbIds;

      const userPref = extractUserPreference(
        userContext,
        subscribedOtts,
        intent.personNames,
      );

      if (intent.confidence === 'high') {
        const mergedFilters: ContentSearchFilters = {
          ...filters,
          relaxableFilterKeys: [],
        };
        const relaxableFilterKeys: RelaxableFilterKey[] = [];

        if (
          !mergedFilters.ottProviderNames?.length &&
          userPref.ottProviderNames.length > 0
        ) {
          mergedFilters.ottProviderNames = userPref.ottProviderNames;
          relaxableFilterKeys.push('ottProviderNames');
        }
        if (
          !mergedFilters.genres?.length &&
          userPref.preferredGenres.length > 0
        ) {
          mergedFilters.genres = userPref.preferredGenres;
          relaxableFilterKeys.push('genres');
        }
        if (
          !mergedFilters.countries?.length &&
          userPref.preferredCountries.length > 0
        ) {
          mergedFilters.countries = userPref.preferredCountries;
          relaxableFilterKeys.push('countries');
        }
        mergedFilters.relaxableFilterKeys = relaxableFilterKeys;

        if (userPref.excludeGenres.length > 0) {
          const effectiveExcludeGenres = userPref.excludeGenres.filter(
            (g) => !mergedFilters.genres?.includes(g),
          );
          if (effectiveExcludeGenres.length > 0) {
            mergedFilters.excludeGenres = effectiveExcludeGenres;
          }
        }
        if (userPref.excludePersonNames.length > 0) {
          const effectiveExcludePersons = userPref.excludePersonNames.filter(
            (p) => !mergedFilters.personNames?.includes(p),
          );
          if (effectiveExcludePersons.length > 0) {
            mergedFilters.excludePersonNames = effectiveExcludePersons;
          }
        }
        candidateRerankContext = this.buildCandidateRerankContext(
          intent,
          mergedFilters,
        );

        const enrichedQuery = enrichQueryWithPreference(
          semanticQuery,
          userPref,
          intent,
        );

        similarContents =
          await this.recommendationSearchService.searchWithFilters(
            enrichedQuery,
            20,
            referenceExcludeTmdbIds,
            mergedFilters,
            referenceEmbedding ?? undefined,
            ...signalArgs,
          );
      } else {
        if (userPref.hasData) {
          // 모호한 요청이므로 intent 필터를 쓰지 않고 유저 선호로만 검색한다.
          const prefOnlyFilters: ContentSearchFilters = {
            relaxableFilterKeys: [],
          };
          const relaxableFilterKeys: RelaxableFilterKey[] = [];
          if (userPref.ottProviderNames.length > 0) {
            prefOnlyFilters.ottProviderNames = userPref.ottProviderNames;
            relaxableFilterKeys.push('ottProviderNames');
          }
          if (userPref.preferredGenres.length > 0) {
            prefOnlyFilters.genres = userPref.preferredGenres;
            relaxableFilterKeys.push('genres');
          }
          if (userPref.preferredCountries.length > 0) {
            prefOnlyFilters.countries = userPref.preferredCountries;
            relaxableFilterKeys.push('countries');
          }
          if (userPref.excludeGenres.length > 0)
            prefOnlyFilters.excludeGenres = userPref.excludeGenres;
          if (userPref.excludePersonNames.length > 0)
            prefOnlyFilters.excludePersonNames = userPref.excludePersonNames;
          prefOnlyFilters.relaxableFilterKeys = relaxableFilterKeys;
          candidateRerankContext = this.buildCandidateRerankContext(
            intent,
            prefOnlyFilters,
          );

          const enrichedQuery = enrichQueryWithPreference(
            semanticQuery,
            userPref,
            intent,
          );

          similarContents =
            await this.recommendationSearchService.searchWithFilters(
              enrichedQuery,
              20,
              referenceExcludeTmdbIds,
              prefOnlyFilters,
              referenceEmbedding ?? undefined,
              ...signalArgs,
            );
        } else {
          similarContents =
            await this.recommendationSearchService.searchSimilar(
              semanticQuery,
              20,
              referenceExcludeTmdbIds,
              referenceEmbedding ?? undefined,
              ...signalArgs,
            );
        }
      }
      if (signal?.aborted) return;
      endSearchStage();
    }

    const previouslyRecommended = extractPreviouslyRecommendedTitles(
      history || [],
    );

    const confirmedRecommendationCandidates =
      this.recommendationCandidateService.selectConfirmedRecommendationCandidates(
        similarContents,
        intent.contentType,
        previouslyRecommended,
        candidateRerankContext,
      );

    const systemPrompt = buildSystemPrompt(
      userContext,
      subscribedOtts,
      OTT_PROVIDERS,
      confirmedRecommendationCandidates,
      intent,
      previouslyRecommended,
    );

    if (signal?.aborted) return;

    // 부분 응답을 보낸 뒤 검증에 실패하면 client를 reset하고 한 번 재생성한다.
    // 첫 호출이 제때 출력을 시작하지 않아도 끊고 재생성하지만, 마지막 호출은 끊지 않고 기다린다.
    let resolvedResponse: {
      text: string;
      recommendations: ReturnType<
        StructuredChatStreamAccumulator['finalize']
      >['recommendations'];
    } | null = null;
    const endAnswerStage = timer.startStage('answer');
    let attemptSystemPrompt = systemPrompt;
    for (let attempt = 0; attempt < OPENAI_CHAT_MAX_ATTEMPTS; attempt += 1) {
      const isLastAttempt = attempt === OPENAI_CHAT_MAX_ATTEMPTS - 1;
      timer.startAnswerAttempt();
      const accumulator = new StructuredChatStreamAccumulator();
      const stream = this.chatResponseStreamService.startResponseStream(
        attemptSystemPrompt,
        history,
        content,
        signal,
      );

      if (signal?.aborted) return;

      try {
        const structuredResponseText =
          await this.chatResponseStreamService.collectAndEmitStructuredResponse(
            stream,
            accumulator,
            confirmedRecommendationCandidates,
            (text) => emit('text', { content: text }),
            signal,
            isLastAttempt ? undefined : OPENAI_CHAT_FIRST_OUTPUT_TIMEOUT_MS,
          );
        if (signal?.aborted) return;

        const finalized = accumulator.finalize(
          parseStructuredChatResponse(structuredResponseText),
          confirmedRecommendationCandidates,
          {
            requireRecommendations:
              isExplicitRecommendationRequest(content) &&
              confirmedRecommendationCandidates.length > 0,
          },
        );
        if (finalized.remainingText) {
          emit('text', { content: finalized.remainingText });
        }
        resolvedResponse = {
          text: finalized.text,
          recommendations: finalized.recommendations,
        };
        break;
      } catch (error) {
        if (accumulator.getEmittedText() && !signal?.aborted) {
          emit('reset', {});
        }
        if (error instanceof ChatFirstOutputTimeoutError && !isLastAttempt) {
          // 응답 형식이 틀린 것이 아니므로 재생성 지시를 붙이지 않는다.
          timer.markAnswerTimeout();
          continue;
        }
        if (!(error instanceof BadRequestException) || isLastAttempt) {
          throw error;
        }
        attemptSystemPrompt = `${systemPrompt}${STRUCTURED_RESPONSE_RETRY_INSTRUCTION}`;
      }
    }

    if (!resolvedResponse) {
      throw new BadRequestException(
        'AI 응답을 생성하지 못했습니다. 다시 시도해주세요.',
      );
    }
    if (signal?.aborted) return;
    endAnswerStage();

    if (resolvedResponse.recommendations.length > 0) {
      emit('recommendations', {
        recommendations: resolvedResponse.recommendations,
      });
      if (signal?.aborted) return;
      const matchedKeys = new Set(
        resolvedResponse.recommendations.map(
          (recommendation) =>
            `${recommendation.contentType}:${recommendation.tmdbId}`,
        ),
      );
      this.recommendationCandidateService.cacheRecommendationMetadataInBackground(
        confirmedRecommendationCandidates.filter((candidate) =>
          matchedKeys.has(`${candidate.contentType}:${candidate.tmdbId}`),
        ),
      );
    }

    if (signal?.aborted) return;
    emit('done', {});
  }

  private buildCandidateRerankContext(
    intent: ParsedIntent,
    filters: ContentSearchFilters,
  ): RecommendationRerankContext {
    return {
      contentType: intent.contentType ?? undefined,
      genres: filters.genres ?? [],
      countries: filters.countries ?? [],
      personNames: filters.personNames ?? [],
    };
  }
}
