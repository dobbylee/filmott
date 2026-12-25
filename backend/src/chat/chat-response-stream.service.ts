import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type OpenAI from 'openai';
import { OpenAIChatClient } from '../integrations/openai/openai-chat.client';
import {
  AI_TEXT_MODEL,
  AI_TEXT_REASONING_EFFORT,
} from '../common/ai-text.constants';
import type { ChatHistoryMessageDto } from './dto/send-message.dto';
import { CHAT_RESPONSE_FORMAT } from './structured-chat-response';
import {
  ContentFilterFinishReasonError,
  LengthFinishReasonError,
} from 'openai/error';
import type { ChatCompletionStream } from 'openai/lib/ChatCompletionStream';
import { ZodError } from 'zod';
import type { SimilarContent } from '../recommendation/recommendation.types';
import type { StructuredChatResponse } from './structured-chat-response';
import { StructuredChatStreamAccumulator } from './structured-chat-stream';
import { getStructuredChatProgress } from './structured-chat-progress';

const INCOMPLETE_RESPONSE_MESSAGE =
  'AI 응답이 완성되기 전에 종료되었습니다. 다시 시도해주세요.';

/** 정해진 시간 안에 모델 출력이 하나도 오지 않아 호출을 끊었다. 화면에 보낸 본문은 없다. */
export class ChatFirstOutputTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`AI 응답이 ${timeoutMs}ms 안에 시작되지 않았습니다.`);
    this.name = 'ChatFirstOutputTimeoutError';
  }
}

@Injectable()
export class ChatResponseStreamService {
  constructor(private readonly openai: OpenAIChatClient) {}

  isAvailable(): boolean {
    return this.openai.isAvailable();
  }

  startResponseStream(
    systemPrompt: string,
    history: readonly Pick<ChatHistoryMessageDto, 'role' | 'content'>[],
    content: string,
    signal?: AbortSignal,
  ): ChatCompletionStream<StructuredChatResponse> {
    return this.openai.stream(
      {
        model: AI_TEXT_MODEL,
        reasoning_effort: AI_TEXT_REASONING_EFFORT,
        max_completion_tokens: 4096,
        response_format: CHAT_RESPONSE_FORMAT,
        messages: [
          { role: 'system', content: systemPrompt },
          ...(history || []).map((message) => ({
            role: message.role,
            content: message.content,
          })),
          { role: 'user', content },
        ],
      },
      { timeout: 30_000, signal },
    );
  }

  async collectAndEmitStructuredResponse(
    stream: ChatCompletionStream<StructuredChatResponse>,
    accumulator: StructuredChatStreamAccumulator,
    candidates: SimilarContent[],
    emitText: (content: string) => void,
    signal?: AbortSignal,
    firstOutputTimeoutMs?: number,
  ): Promise<string> {
    let firstOutputTimer: NodeJS.Timeout | undefined;
    // SDK는 재시도 대기(retry-after) 중에 abort를 확인하지 않는다. 스트림이 끝나기를 기다리지 않고
    // 제한 시간에 바로 거절한다. 끊긴 호출은 대기가 끝나도 새 요청을 보내지 않는다.
    const firstOutputTimeout =
      firstOutputTimeoutMs === undefined
        ? undefined
        : new Promise<never>((_, reject) => {
            firstOutputTimer = setTimeout(() => {
              // 사용자가 먼저 끊었으면 다시 부르지 않도록 중단으로 끝나게 둔다.
              if (signal?.aborted) return;
              reject(new ChatFirstOutputTimeoutError(firstOutputTimeoutMs));
              stream.abort();
            }, firstOutputTimeoutMs);
          });
    let accumulatorErrorMessage: string | null = null;
    let partialResponseText = '';
    const handleContentDelta = ({
      delta,
      parsed,
    }: {
      delta: string;
      parsed: unknown;
    }) => {
      if (accumulatorErrorMessage || signal?.aborted) return;
      partialResponseText += delta;

      try {
        for (const content of accumulator.consume(
          parsed,
          candidates,
          getStructuredChatProgress(partialResponseText),
        )) {
          emitText(content);
        }
      } catch (error) {
        accumulatorErrorMessage =
          error instanceof Error ? error.message : String(error);
        stream.abort();
      }
    };

    // OpenAI SDK의 Structured Outputs stream helper에서만 부분 parsed snapshot을 제공한다.
    // 테스트용 최소 AsyncIterable은 on/off가 없으므로 최종 검증 경로만 수행한다.
    const eventStream =
      stream as ChatCompletionStream<StructuredChatResponse> & {
        on?: (
          event: 'content.delta',
          listener: typeof handleContentDelta,
        ) => unknown;
        off?: (
          event: 'content.delta',
          listener: typeof handleContentDelta,
        ) => unknown;
      };
    eventStream.on?.('content.delta', handleContentDelta);

    try {
      const collecting = this.collectStructuredResponse(stream, signal, () =>
        clearTimeout(firstOutputTimer),
      );
      const responseText = await (firstOutputTimeout
        ? Promise.race([collecting, firstOutputTimeout])
        : collecting);
      if (accumulatorErrorMessage) {
        throw new BadRequestException(accumulatorErrorMessage);
      }
      return responseText;
    } catch (error) {
      if (accumulatorErrorMessage) {
        throw new BadRequestException(accumulatorErrorMessage);
      }
      if (
        error instanceof LengthFinishReasonError ||
        error instanceof ContentFilterFinishReasonError
      ) {
        throw new BadRequestException(INCOMPLETE_RESPONSE_MESSAGE);
      }
      if (
        error instanceof Error &&
        (error.cause instanceof SyntaxError || error.cause instanceof ZodError)
      ) {
        throw new BadRequestException(
          'AI 응답 형식이 올바르지 않습니다. 다시 시도해주세요.',
        );
      }
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(firstOutputTimer);
      eventStream.off?.('content.delta', handleContentDelta);
    }
  }

  async collectStructuredResponse(
    stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
    signal?: AbortSignal,
    onOutput?: () => void,
  ): Promise<string> {
    let responseText = '';
    let refusalText = '';
    let finishReason: OpenAI.Chat.ChatCompletionChunk.Choice['finish_reason'] =
      null;

    for await (const chunk of stream) {
      if (signal?.aborted) return '';

      const choice = chunk.choices[0];
      if (choice?.delta?.content || choice?.delta?.refusal) onOutput?.();
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (choice?.delta?.content) responseText += choice.delta.content;
      if (choice?.delta?.refusal) refusalText += choice.delta.refusal;
    }

    if (signal?.aborted) return '';
    if (refusalText.trim()) {
      throw new ForbiddenException(
        '요청하신 내용에는 답변을 제공할 수 없습니다. 다른 조건으로 질문해주세요.',
      );
    }
    if (finishReason !== 'stop') {
      throw new BadRequestException(INCOMPLETE_RESPONSE_MESSAGE);
    }
    if (!responseText.trim()) {
      throw new BadRequestException('AI 응답을 생성하지 못했습니다.');
    }

    return responseText;
  }
}
