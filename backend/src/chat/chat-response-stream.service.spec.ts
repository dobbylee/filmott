import type OpenAI from 'openai';
import type { OpenAIChatClient } from '../integrations/openai/openai-chat.client';
import { CHAT_RESPONSE_FORMAT } from './structured-chat-response';
import type { ChatHistoryMessageDto } from './dto/send-message.dto';
import OpenAIClient, { OpenAIError } from 'openai';
import { LengthFinishReasonError } from 'openai/error';
import type { ChatCompletionStream } from 'openai/lib/ChatCompletionStream';
import {
  ChatFirstOutputTimeoutError,
  ChatResponseStreamService,
} from './chat-response-stream.service';
import type { SimilarContent } from '../recommendation/recommendation.types';
import type { StructuredChatResponse } from './structured-chat-response';
import { StructuredChatStreamAccumulator } from './structured-chat-stream';

function createStream(
  chunks: string[],
  finishReason: 'stop' | 'length' | null = 'stop',
): AsyncIterable<OpenAI.Chat.ChatCompletionChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const content of chunks) {
        yield {
          choices: [{ delta: { content }, finish_reason: null, index: 0 }],
        } as OpenAI.Chat.ChatCompletionChunk;
      }
      if (finishReason) {
        yield {
          choices: [{ delta: {}, finish_reason: finishReason, index: 0 }],
        } as OpenAI.Chat.ChatCompletionChunk;
      }
    },
  };
}

function createFailingStructuredStream(
  error: Error,
): ChatCompletionStream<StructuredChatResponse> {
  return {
    on: jest.fn(),
    off: jest.fn(),
    abort: jest.fn(),
    [Symbol.asyncIterator]() {
      return {
        next: () => Promise.reject(error),
      };
    },
  } as unknown as ChatCompletionStream<StructuredChatResponse>;
}

function createLunaOrderedStructuredStream(): ChatCompletionStream<StructuredChatResponse> {
  type ContentDeltaListener = (event: {
    delta: string;
    parsed: unknown;
  }) => void;
  const listeners = new Set<ContentDeltaListener>();
  const events = [
    {
      delta:
        '{"followUpQuestion":"다른 분위기도 원하세요?","message":"","recommendations":[',
      parsed: {
        followUpQuestion: '다른 분위기도 원하세요?',
        message: '',
        recommendations: [],
      },
    },
    {
      delta: '{"contentType":"movie","reason":"강렬해요.","tmdbId":496243}',
      parsed: {
        followUpQuestion: '다른 분위기도 원하세요?',
        message: '',
        recommendations: [
          {
            contentType: 'movie',
            reason: '강렬해요.',
            tmdbId: 496243,
          },
        ],
      },
    },
    {
      delta: ']}',
      parsed: {
        followUpQuestion: '다른 분위기도 원하세요?',
        message: '',
        recommendations: [
          {
            contentType: 'movie',
            reason: '강렬해요.',
            tmdbId: 496243,
          },
        ],
      },
    },
  ];

  return {
    on: jest.fn((event: string, listener: ContentDeltaListener) => {
      if (event === 'content.delta') listeners.add(listener);
      return undefined;
    }),
    off: jest.fn((event: string, listener: ContentDeltaListener) => {
      if (event === 'content.delta') listeners.delete(listener);
      return undefined;
    }),
    abort: jest.fn(),
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        for (const listener of listeners) listener(event);
        yield {
          choices: [
            { delta: { content: event.delta }, finish_reason: null, index: 0 },
          ],
        } as OpenAI.Chat.ChatCompletionChunk;
      }
      yield {
        choices: [{ delta: {}, finish_reason: 'stop', index: 0 }],
      } as OpenAI.Chat.ChatCompletionChunk;
    },
  } as unknown as ChatCompletionStream<StructuredChatResponse>;
}

const candidates: SimilarContent[] = [
  {
    contentId: 1,
    tmdbId: 496243,
    contentType: 'movie',
    title: '기생충',
    posterUrl: '/parasite.jpg',
    genres: [],
    voteAverage: 8.5,
    description: '',
    similarity: 0.9,
    director: null,
    originCountry: 'KR',
    overview: null,
  },
];

describe('ChatResponseStreamService', () => {
  const client = { stream: jest.fn(), isAvailable: jest.fn() };
  const service = new ChatResponseStreamService(
    client as unknown as OpenAIChatClient,
  );

  beforeEach(() => jest.clearAllMocks());

  it.each([true, false])(
    '공용 client의 사용 가능 상태 %s를 그대로 반환해야 한다',
    (available) => {
      client.isAvailable.mockReturnValue(available);
      expect(service.isAvailable()).toBe(available);
      expect(client.stream).not.toHaveBeenCalled();
    },
  );

  it('이력의 역할과 본문만 순서대로 넣고 기존 설정과 signal로 stream을 한 번 생성해야 한다', () => {
    const signal = new AbortController().signal;
    const history: ChatHistoryMessageDto[] = [
      { role: 'user', content: '이전 질문' },
      {
        role: 'assistant',
        content: '이전 답변',
        recommendations: [
          { tmdbId: 496243, contentType: 'movie', title: '기생충' },
        ],
      },
    ];
    const stream = createLunaOrderedStructuredStream();
    client.stream.mockReturnValue(stream);
    expect(
      service.startResponseStream('시스템', history, '현재 질문', signal),
    ).toBe(stream);
    expect(client.stream).toHaveBeenCalledTimes(1);
    expect(client.stream).toHaveBeenCalledWith(
      {
        model: 'gpt-6-luna',
        reasoning_effort: 'medium',
        max_completion_tokens: 4096,
        response_format: CHAT_RESPONSE_FORMAT,
        messages: [
          { role: 'system', content: '시스템' },
          { role: 'user', content: '이전 질문' },
          { role: 'assistant', content: '이전 답변' },
          { role: 'user', content: '현재 질문' },
        ],
      },
      { timeout: 30_000, signal },
    );
    expect(history[1].recommendations).toHaveLength(1);
  });

  it('구조화 JSON chunk를 client에 노출하지 않고 하나로 수집해야 한다', async () => {
    await expect(
      service.collectStructuredResponse(
        createStream([
          '{"message":"안녕",',
          '"recommendations":[],',
          '"followUpQuestion":""}',
        ]),
      ),
    ).resolves.toBe(
      '{"message":"안녕","recommendations":[],"followUpQuestion":""}',
    );
  });

  it('recommendations가 마지막인 Luna snapshot도 배열이 닫힐 때 검증해야 한다', async () => {
    const emitText = jest.fn();

    await expect(
      service.collectAndEmitStructuredResponse(
        createLunaOrderedStructuredStream(),
        new StructuredChatStreamAccumulator(),
        candidates,
        emitText,
      ),
    ).resolves.toBe(
      '{"followUpQuestion":"다른 분위기도 원하세요?","message":"","recommendations":[{"contentType":"movie","reason":"강렬해요.","tmdbId":496243}]}',
    );
    expect(emitText.mock.calls.map(([text]) => text)).toEqual([
      '**기생충** - 강렬해요.',
      '\n\n다른 분위기도 원하세요?',
    ]);
  });

  it('finish_reason이 stop이 아니면 불완전 응답으로 거부해야 한다', async () => {
    await expect(
      service.collectStructuredResponse(createStream(['{}'], 'length')),
    ).rejects.toThrow('AI 응답이 완성되기 전에 종료되었습니다');
  });

  it('본문이 비어 있으면 응답 생성 실패로 거부해야 한다', async () => {
    await expect(
      service.collectStructuredResponse(createStream(['   '])),
    ).rejects.toThrow('AI 응답을 생성하지 못했습니다');
  });

  it('모델이 안전상 거절하면 본문을 노출하지 않고 거절 응답으로 처리해야 한다', async () => {
    const refusalStream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk> = {
      async *[Symbol.asyncIterator]() {
        yield {
          choices: [
            {
              delta: { refusal: '처리할 수 없는 요청입니다.' },
              finish_reason: null,
              index: 0,
            },
          ],
        } as OpenAI.Chat.ChatCompletionChunk;
        yield {
          choices: [{ delta: {}, finish_reason: 'stop', index: 0 }],
        } as OpenAI.Chat.ChatCompletionChunk;
      },
    };

    await expect(
      service.collectStructuredResponse(refusalStream),
    ).rejects.toThrow(
      '요청하신 내용에는 답변을 제공할 수 없습니다. 다른 조건으로 질문해주세요.',
    );
  });

  it('SDK의 길이 종료 오류는 기존 재생성 가능한 불완전 응답 오류로 변환해야 한다', async () => {
    await expect(
      service.collectAndEmitStructuredResponse(
        createFailingStructuredStream(new LengthFinishReasonError()),
        new StructuredChatStreamAccumulator(),
        [],
        jest.fn(),
      ),
    ).rejects.toThrow('AI 응답이 완성되기 전에 종료되었습니다');
  });

  it('SDK가 감싼 최종 JSON 파싱 오류는 기존 재생성 가능한 형식 오류로 변환해야 한다', async () => {
    const sdkError = new OpenAIError('structured parse failed');
    sdkError.cause = new SyntaxError('invalid JSON');

    await expect(
      service.collectAndEmitStructuredResponse(
        createFailingStructuredStream(sdkError),
        new StructuredChatStreamAccumulator(),
        [],
        jest.fn(),
      ),
    ).rejects.toThrow('AI 응답 형식이 올바르지 않습니다');
  });

  describe('첫 출력 제한 시간', () => {
    const answer =
      '{"message":"안녕하세요.","recommendations":[],"followUpQuestion":""}';
    const frame = (delta: Record<string, string>, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'stream',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-6-luna',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    // 실제 SDK의 abort·종료 순서를 거치도록 fetch만 바꾼다.
    function collect(
      fetch: (signal: AbortSignal) => Promise<Response>,
      {
        timeoutMs,
        signal,
        maxRetries = 0,
      }: { timeoutMs?: number; signal?: AbortSignal; maxRetries?: number },
    ) {
      const sdk = new OpenAIClient({
        apiKey: 'test-key',
        maxRetries,
        fetch: (_url, init) => fetch(init!.signal as AbortSignal),
      });
      client.stream.mockImplementation(
        (...args: Parameters<OpenAIChatClient['stream']>) =>
          sdk.chat.completions.stream(...args),
      );
      const emitText = jest.fn();
      const result = service.collectAndEmitStructuredResponse(
        service.startResponseStream('시스템', [], '안녕', signal),
        new StructuredChatStreamAccumulator(),
        [],
        emitText,
        signal,
        timeoutMs,
      );
      return { result, emitText };
    }
    // 실제 fetch처럼 중단되면 본문 읽기도 실패한다. push가 끝나도 열려 있으면 stalled를 준다.
    const sse = (
      signal: AbortSignal,
      write: (push: (text: string) => void) => Promise<void> | void,
      { stalled = false } = {},
    ) =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            signal.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError')),
            );
            await write((text) =>
              controller.enqueue(new TextEncoder().encode(text)),
            );
            if (!stalled && !signal.aborted) controller.close();
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    const neverResponds = (signal: AbortSignal) =>
      new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });

    it('응답 header가 오지 않으면 호출을 끊고 시간 초과로 알려야 한다', async () => {
      let upstream: AbortSignal | undefined;
      const { result, emitText } = collect(
        (signal) => {
          upstream = signal;
          return neverResponds(signal);
        },
        { timeoutMs: 30 },
      );

      await expect(result).rejects.toBeInstanceOf(ChatFirstOutputTimeoutError);
      expect(upstream?.aborted).toBe(true);
      expect(emitText).not.toHaveBeenCalled();
    });

    it('본문 없는 첫 chunk만 오고 멈추면 출력이 시작된 것으로 보지 않아야 한다', async () => {
      const { result } = collect(
        (signal) =>
          Promise.resolve(
            sse(
              signal,
              (push) => push(frame({ role: 'assistant', content: '' }, null)),
              { stalled: true },
            ),
          ),
        { timeoutMs: 30 },
      );

      await expect(result).rejects.toBeInstanceOf(ChatFirstOutputTimeoutError);
    });

    it('제한 시간 안에 출력이 시작되면 끝나는 시각이 늦어도 끊지 않아야 한다', async () => {
      const { result } = collect(
        (signal) =>
          Promise.resolve(
            sse(signal, async (push) => {
              push(
                frame({ role: 'assistant', content: answer.slice(0, 5) }, null),
              );
              await wait(300);
              push(frame({ content: answer.slice(5) }, null));
              push(frame({}, 'stop') + 'data: [DONE]\n\n');
            }),
          ),
        { timeoutMs: 150 },
      );

      await expect(result).resolves.toBe(answer);
    });

    it('제한 시간을 주지 않으면 늦게 시작한 출력도 끝까지 기다려야 한다', async () => {
      const { result } = collect(async (signal) => {
        await wait(60);
        return sse(signal, (push) => {
          push(frame({ role: 'assistant', content: answer }, null));
          push(frame({}, 'stop') + 'data: [DONE]\n\n');
        });
      }, {});

      await expect(result).resolves.toBe(answer);
    });

    it('사용자가 먼저 연결을 끊으면 시간 초과로 바꾸지 않아야 한다', async () => {
      const user = new AbortController();
      const { result } = collect(neverResponds, {
        timeoutMs: 1000,
        signal: user.signal,
      });
      setTimeout(() => user.abort(), 20);

      const error: unknown = await result.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ChatFirstOutputTimeoutError);
    });

    const rateLimited = (retryAfterMs: number) => () =>
      Promise.resolve(
        Response.json(
          { error: { message: 'busy' } },
          {
            status: 429,
            headers: { 'retry-after-ms': String(retryAfterMs) },
          },
        ),
      );

    it('SDK가 재시도를 기다리는 중이어도 제한 시간에 바로 끝내고 추가 요청을 보내지 않아야 한다', async () => {
      const fetch = jest.fn(rateLimited(400));
      const startedAt = performance.now();
      const { result } = collect(fetch, { timeoutMs: 50, maxRetries: 2 });

      await expect(result).rejects.toBeInstanceOf(ChatFirstOutputTimeoutError);
      expect(performance.now() - startedAt).toBeLessThan(300);
      await wait(500);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('재시도 대기 중 사용자가 끊은 뒤 제한 시간이 지나도 시간 초과로 바꾸지 않아야 한다', async () => {
      const user = new AbortController();
      const { result } = collect(rateLimited(200), {
        timeoutMs: 60,
        signal: user.signal,
        maxRetries: 2,
      });
      setTimeout(() => user.abort(), 20);

      const error: unknown = await result.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ChatFirstOutputTimeoutError);
    });
  });
});
