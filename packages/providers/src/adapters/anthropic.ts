import { randomUUID } from 'node:crypto';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  FinishReason,
  MessageContent,
  ToolCall,
} from '@arbitergate/contracts';
import { ProviderError, normalizeFetchError, normalizeHttpError } from '../errors.js';
import { assertSafeEndpointUrlWithDns, type SsrfGuardOptions } from '../ssrf-guard.js';
import { composeAbortSignal, parseSseStream } from '../stream-parsers.js';
import type { FetchFn, ProviderAdapter, ProviderExecutionOptions } from '../types.js';

export interface AnthropicAdapterConfig {
  apiKey: string;
  baseUrl?: string;
  anthropicVersion?: string;
  defaultMaxTokens?: number;
  defaultTimeoutMs?: number;
  name?: string;
  ssrf?: SsrfGuardOptions;
  fetchFn?: FetchFn;
}

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicResponseBody {
  id: string;
  model: string;
  stop_reason: string | null;
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    | { type: string }
  >;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

function extractTextContent(content: MessageContent | null | undefined): string {
  if (!content) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

function mapStopReason(stopReason: string | null | undefined): FinishReason | null {
  switch (stopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      return null;
  }
}

function convertMessages(messages: ChatMessage[]): {
  system?: string;
  anthropicMessages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const anthropicMessages: AnthropicMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractTextContent(msg.content);
      if (text) {
        systemParts.push(text);
      }
      continue;
    }

    if (msg.role === 'user') {
      anthropicMessages.push({
        role: 'user',
        content: extractTextContent(msg.content),
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [];
      const text = extractTextContent(msg.content);
      if (text) {
        blocks.push({ type: 'text', text });
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          let input: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(tc.function.arguments) as unknown;
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>;
            }
          } catch {
            input = { raw: tc.function.arguments };
          }
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input,
          });
        }
      }
      anthropicMessages.push({
        role: 'assistant',
        content: blocks.length > 0 ? blocks : text,
      });
      continue;
    }

    if (msg.role === 'tool') {
      const text = typeof msg.content === 'string' ? msg.content : extractTextContent(msg.content);
      const toolResultBlock: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id,
        content: text,
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({
          role: 'user',
          content: [toolResultBlock],
        });
      }
    }
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    anthropicMessages,
  };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly provider = 'anthropic' as const;
  readonly name: string;
  readonly execution = 'cloud' as const;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;
  private readonly defaultMaxTokens: number;
  private readonly defaultTimeoutMs: number;
  private readonly ssrf: SsrfGuardOptions;
  private readonly fetchFn: FetchFn;

  constructor(config: AnthropicAdapterConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    this.anthropicVersion = config.anthropicVersion ?? '2023-06-01';
    this.defaultMaxTokens = config.defaultMaxTokens ?? 4096;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 60_000;
    this.name = config.name ?? 'anthropic';
    this.ssrf = config.ssrf ?? {};
    this.fetchFn = config.fetchFn ?? fetch;
  }

  private buildHeaders(requestId?: string): Record<string, string> {
    return {
      'content-type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': this.anthropicVersion,
      ...(requestId ? { 'x-request-id': requestId } : {}),
    };
  }

  private buildPayload(
    request: ChatCompletionRequest,
    stream: boolean,
    options?: ProviderExecutionOptions
  ): Record<string, unknown> {
    const { system, anthropicMessages } = convertMessages(request.messages);
    const maxTokens =
      request.max_completion_tokens ?? request.max_tokens ?? this.defaultMaxTokens;

    const resolvedModel = options?.modelOverride ?? request.model;
    const payload: Record<string, unknown> = {
      model: resolvedModel,
      max_tokens: maxTokens,
      messages: anthropicMessages,
      stream,
    };

    if (system) {
      payload['system'] = system;
    }
    // Anthropic Claude 5.x models reject the deprecated `temperature` parameter (HTTP 400).
    const temperatureDeprecated = /^claude-[a-z]+-5(?:\b|-)/i.test(resolvedModel);
    if (request.temperature !== undefined && !temperatureDeprecated) {
      payload['temperature'] = request.temperature;
    }
    if (request.top_p !== undefined) {
      payload['top_p'] = request.top_p;
    }
    if (request.stop !== undefined) {
      payload['stop_sequences'] = Array.isArray(request.stop) ? request.stop : [request.stop];
    }
    if (request.tools && request.tools.length > 0) {
      payload['tools'] = request.tools.map((t) => ({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        input_schema: t.function.parameters ?? { type: 'object', properties: {} },
      }));
    }
    if (request.tool_choice !== undefined) {
      if (request.tool_choice === 'auto') {
        payload['tool_choice'] = { type: 'auto' };
      } else if (request.tool_choice === 'required') {
        payload['tool_choice'] = { type: 'any' };
      } else if (request.tool_choice === 'none') {
        payload['tool_choice'] = { type: 'none' };
      } else if (typeof request.tool_choice === 'object') {
        payload['tool_choice'] = { type: 'tool', name: request.tool_choice.function.name };
      }
    }

    const extra = {
      ...(request.x_arbiter?.providerOptions ?? {}),
      ...(options?.providerOptions ?? {}),
    };
    return { ...payload, ...extra };
  }

  async complete(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): Promise<ChatCompletionResponse> {
    const endpoint = `${this.baseUrl}/v1/messages`;
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    try {
      if (abort.signal.aborted) {
        throw abort.signal.reason ?? new Error('Request aborted');
      }
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: this.buildHeaders(options?.requestId),
        body: JSON.stringify(this.buildPayload(request, false, options)),
        signal: abort.signal,
        redirect: 'error',
      });

      if (!response.ok) {
        const rawBody = await response.text().catch(() => '');
        throw normalizeHttpError(
          this.provider,
          response.status,
          rawBody,
          response.headers.get('retry-after')
        );
      }

      const data = (await response.json()) as AnthropicResponseBody;
      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];

      for (const block of data.content ?? []) {
        if (block.type === 'text' && 'text' in block) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use' && 'id' in block && 'name' in block && 'input' in block) {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        }
      }

      const promptTokens = data.usage?.input_tokens ?? 0;
      const completionTokens = data.usage?.output_tokens ?? 0;

      return {
        id: data.id || `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: options?.responseModelId ?? data.model ?? request.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: textParts.length > 0 ? textParts.join('') : null,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: mapStopReason(data.stop_reason) ?? 'stop',
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      };
    } catch (err) {
      throw normalizeFetchError(this.provider, err, {
        callerAborted: abort.isCallerAborted(),
        timedOut: abort.isTimedOut(),
      });
    } finally {
      abort.cleanup();
    }
  }

  async *stream(
    request: ChatCompletionRequest,
    options?: ProviderExecutionOptions
  ): AsyncIterable<ChatCompletionChunk> {
    const endpoint = `${this.baseUrl}/v1/messages`;
    await assertSafeEndpointUrlWithDns(endpoint, this.ssrf, this.provider);

    const abort = composeAbortSignal(options?.signal, options?.timeoutMs ?? this.defaultTimeoutMs);
    const created = Math.floor(Date.now() / 1000);
    let completionId = `chatcmpl-${randomUUID()}`;
    let modelId = options?.responseModelId ?? request.model;
    let promptTokens = 0;
    let completionTokens = 0;
    let nextToolCallIndex = 0;
    const blockIndexToToolIndex = new Map<number, number>();
    let sentRole = false;

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          ...this.buildHeaders(options?.requestId),
          accept: 'text/event-stream',
        },
        body: JSON.stringify(this.buildPayload(request, true, options)),
        signal: abort.signal,
        redirect: 'error',
      });

      if (!response.ok) {
        const rawBody = await response.text().catch(() => '');
        throw normalizeHttpError(
          this.provider,
          response.status,
          rawBody,
          response.headers.get('retry-after')
        );
      }

      if (!response.body) {
        throw new ProviderError({
          code: 'stream_error',
          provider: this.provider,
          httpStatus: 502,
          retryable: true,
          message: 'Anthropic returned an empty streaming body.',
        });
      }

      for await (const sse of parseSseStream(response.body, abort.signal)) {
        const trimmed = sse.data.trim();
        if (!trimmed) {
          continue;
        }

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(trimmed) as Record<string, unknown>;
        } catch (parseErr) {
          throw new ProviderError({
            code: 'stream_error',
            provider: this.provider,
            httpStatus: 502,
            retryable: false,
            message: 'Anthropic emitted invalid JSON in SSE stream.',
            cause: parseErr,
          });
        }

        const eventType = (sse.event ?? payload['type']) as string | undefined;

        if (eventType === 'error') {
          throw normalizeHttpError(this.provider, 502, trimmed);
        }

        if (eventType === 'message_start') {
          const message = payload['message'] as
            | { id?: string; model?: string; usage?: { input_tokens?: number } }
            | undefined;
          if (message?.id) completionId = message.id;
          if (!options?.responseModelId && message?.model) modelId = message.model;
          if (message?.usage?.input_tokens !== undefined) {
            promptTokens = message.usage.input_tokens;
          }
          if (!sentRole) {
            sentRole = true;
            yield {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: '' },
                  finish_reason: null,
                },
              ],
            };
          }
          continue;
        }

        if (eventType === 'content_block_start') {
          const blockIndex = typeof payload['index'] === 'number' ? payload['index'] : 0;
          const block = payload['content_block'] as
            | { type?: string; id?: string; name?: string }
            | undefined;
          if (block?.type === 'tool_use' && block.id && block.name) {
            const toolIdx = nextToolCallIndex++;
            blockIndexToToolIndex.set(blockIndex, toolIdx);
            yield {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [
                {
                  index: 0,
                  delta: {
                    ...(sentRole ? {} : { role: 'assistant' }),
                    tool_calls: [
                      {
                        index: toolIdx,
                        id: block.id,
                        type: 'function',
                        function: { name: block.name, arguments: '' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            };
            sentRole = true;
          }
          continue;
        }

        if (eventType === 'content_block_delta') {
          const blockIndex = typeof payload['index'] === 'number' ? payload['index'] : 0;
          const delta = payload['delta'] as
            | { type?: string; text?: string; partial_json?: string }
            | undefined;

          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            yield {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [
                {
                  index: 0,
                  delta: {
                    ...(sentRole ? {} : { role: 'assistant' }),
                    content: delta.text,
                  },
                  finish_reason: null,
                },
              ],
            };
            sentRole = true;
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const toolIdx = blockIndexToToolIndex.get(blockIndex) ?? 0;
            yield {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelId,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: toolIdx,
                        function: { arguments: delta.partial_json },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            };
          }
          continue;
        }

        if (eventType === 'message_delta') {
          const delta = payload['delta'] as { stop_reason?: string | null } | undefined;
          const usage = payload['usage'] as { output_tokens?: number } | undefined;
          if (usage?.output_tokens !== undefined) {
            completionTokens = usage.output_tokens;
          }
          const finishReason = mapStopReason(delta?.stop_reason) ?? 'stop';
          yield {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: modelId,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: finishReason,
              },
            ],
            ...(request.stream_options?.include_usage
              ? {
                  usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens,
                  },
                }
              : {}),
          };
        }
      }
    } catch (err) {
      throw normalizeFetchError(this.provider, err, {
        callerAborted: abort.isCallerAborted(),
        timedOut: abort.isTimedOut(),
      });
    } finally {
      abort.cleanup();
    }
  }
}
