import {
    emptyUsage,
    ILlmClient,
    ILlmCost,
    ILlmMessage,
    ILlmRequest,
    ILlmRoundResult,
    ILlmSystem,
    LlmError,
    parseToolInput,
    systemText,
    TLlmBlock,
    TRUNCATED_INPUT,
} from './llm.types';
import { parseJson, postStream, readSse } from './sse';

/** Шлюзы с форматом OpenAI Chat Completions: OpenRouter, zveno.ai, GPTunnel. */
export interface IChatCompletionsOptions {
    /** Полный адрес …/chat/completions. */
    url: string;
    headers: Record<string, string>;
    /** Дополнительные поля тела (у GPTunnel — useWalletBalance). */
    extraBody?: Record<string, unknown>;
    /** Стоимость шага из usage, если провайдер её сообщает. */
    costOf?: (usage: Record<string, unknown>) => ILlmCost | null;
}

/** Поля, которые в потоке приходят целиком (не дописываются по кускам). */
const WHOLE_FIELDS = new Set([
    'call_id',
    'format',
    'id',
    'index',
    'name',
    'role',
    'signature',
    'type',
]);

/**
 * Склейка куска потока с уже полученным: строки дописываются, элементы массивов с index — по index, объекты —
 * вглубь. Так собираются и текст, и вызовы инструментов, и размышления модели (reasoning_details) — их надо
 * вернуть провайдеру в следующем шаге как были.
 */
export function mergeDelta(current: unknown, value: unknown, key = ''): unknown {
    if (value === null || value === undefined) return current;
    if (typeof value === 'string') {
        if (WHOLE_FIELDS.has(key)) return value || current;
        return typeof current === 'string' ? current + value : value;
    }
    if (Array.isArray(value)) {
        const list: unknown[] = Array.isArray(current) ? [...current] : [];
        for (const item of value) {
            const index = indexOf(item);
            const at =
                index === null ? -1 : list.findIndex((existing) => indexOf(existing) === index);
            if (at >= 0) list[at] = mergeDelta(list[at], item);
            else list.push(mergeDelta(undefined, item));
        }
        return list;
    }
    if (typeof value === 'object') {
        const base: Record<string, unknown> =
            current && typeof current === 'object' && !Array.isArray(current)
                ? { ...(current as Record<string, unknown>) }
                : {};
        for (const [field, next] of Object.entries(value as Record<string, unknown>))
            base[field] = mergeDelta(base[field], next, field);
        return base;
    }
    return value;
}

function indexOf(item: unknown): null | number {
    const index = (item as { index?: unknown } | null)?.index;
    return typeof index === 'number' ? index : null;
}

const textOf = (blocks: TLlmBlock[]) =>
    blocks
        .filter((block): block is Extract<TLlmBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

/** Наши сообщения → сообщения Chat Completions. Ответы модели этого хода — в её родном виде. */
export function toChatMessages(
    system: ILlmSystem,
    messages: ILlmMessage[],
): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [{ role: 'system', content: systemText(system) }];
    for (const message of messages) {
        if (message.role === 'assistant') {
            if (message.native && typeof message.native === 'object') {
                out.push(message.native as Record<string, unknown>);
                continue;
            }
            const calls = message.content.filter(
                (block): block is Extract<TLlmBlock, { type: 'tool_use' }> =>
                    block.type === 'tool_use',
            );
            out.push({
                role: 'assistant',
                content: textOf(message.content) || (calls.length ? null : ''),
                ...(calls.length
                    ? {
                          tool_calls: calls.map((call) => ({
                              id: call.id,
                              type: 'function',
                              function: {
                                  name: call.name,
                                  arguments: JSON.stringify(call.input ?? {}),
                              },
                          })),
                      }
                    : {}),
            });
            continue;
        }
        for (const block of message.content)
            if (block.type === 'tool_result')
                out.push({ role: 'tool', tool_call_id: block.toolUseId, content: block.content });
        const text = textOf(message.content);
        if (text) out.push({ role: 'user', content: text });
    }
    return out;
}

export class ChatCompletionsClient implements ILlmClient {
    constructor(private readonly options: IChatCompletionsOptions) {}

    async round(request: ILlmRequest): Promise<ILlmRoundResult> {
        const body = {
            model: request.model,
            stream: true,
            max_tokens: request.maxOutputTokens,
            messages: toChatMessages(request.system, request.messages),
            ...(request.tools.length
                ? {
                      tools: request.tools.map((tool) => ({
                          type: 'function',
                          function: {
                              name: tool.name,
                              description: tool.description,
                              parameters: tool.parameters,
                          },
                      })),
                      tool_choice: 'auto',
                  }
                : {}),
            ...this.options.extraBody,
        };
        const response = await postStream(
            this.options.url,
            this.options.headers,
            body,
            request.signal,
        );

        let message: Record<string, unknown> = {};
        let finish: null | string = null;
        let usage: null | Record<string, unknown> = null;
        let requestId: null | string = null;
        for await (const event of readSse(response, request.signal)) {
            if (event.data === '[DONE]') break;
            const chunk = parseJson(event.data);
            if (!chunk) continue;
            if (chunk.error) throw streamError(chunk.error);
            if (!requestId && typeof chunk.id === 'string' && chunk.id) requestId = chunk.id;
            const choice = (Array.isArray(chunk.choices) ? chunk.choices[0] : undefined) as
                | Record<string, unknown>
                | undefined;
            const delta = choice?.delta as Record<string, unknown> | undefined;
            if (delta) {
                if (typeof delta.content === 'string' && delta.content)
                    request.onText(delta.content);
                message = mergeDelta(message, delta) as Record<string, unknown>;
            }
            if (typeof choice?.finish_reason === 'string') finish = choice.finish_reason;
            if (chunk.usage && typeof chunk.usage === 'object')
                usage = chunk.usage as Record<string, unknown>;
        }
        if (finish === 'error') throw new LlmError('server', null, 'stream finished with error');

        const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []) as Array<
            Record<string, unknown>
        >;
        const blocks: TLlmBlock[] = [];
        if (typeof message.content === 'string' && message.content.trim())
            blocks.push({ type: 'text', text: message.content });
        calls.forEach((call, position) => {
            const fn = (call.function ?? {}) as Record<string, unknown>;
            blocks.push({
                type: 'tool_use',
                id: typeof call.id === 'string' && call.id ? call.id : `call_${position}`,
                name: typeof fn.name === 'string' ? fn.name : '',
                input: finish === 'length' ? TRUNCATED_INPUT : parseToolInput(fn.arguments),
            });
        });

        // Ответ модели уходит обратно в следующем шаге: без index, с type у вызовов и с теми же id.
        const native: Record<string, unknown> = { ...message, role: 'assistant' };
        if (calls.length)
            native.tool_calls = calls.map((call, position) => {
                const { index: _index, ...rest } = call;
                return { ...rest, id: rest.id || `call_${position}`, type: 'function' };
            });
        if (typeof native.content !== 'string' || !native.content)
            native.content = calls.length ? null : '';

        return {
            blocks,
            native,
            stop: calls.length
                ? 'tool_use'
                : finish === 'length'
                  ? 'length'
                  : finish === 'content_filter'
                    ? 'refusal'
                    : 'end',
            usage: usage ? usageOf(usage) : emptyUsage(),
            cost: usage && this.options.costOf ? this.options.costOf(usage) : null,
            limits: null,
            requestId,
        };
    }
}

function usageOf(usage: Record<string, unknown>) {
    const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
    const number = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : 0;
    return {
        input: number(usage.prompt_tokens),
        output: number(usage.completion_tokens),
        cacheRead: number(details.cached_tokens),
        cacheWrite: number(details.cache_write_tokens),
    };
}

/** Ошибка внутри потока (OpenRouter присылает её чанком при коде 200). */
function streamError(error: unknown): LlmError {
    const value = (error ?? {}) as Record<string, unknown>;
    const code = typeof value.code === 'number' ? value.code : null;
    const message = typeof value.message === 'string' ? value.message : JSON.stringify(value);
    if (code === 402) return new LlmError('money', code, message);
    if (code === 429) return new LlmError('rate', code, message);
    if (code === 401 || code === 403) return new LlmError('auth', code, message);
    if (code === 503 || code === 529) return new LlmError('overloaded', code, message);
    return new LlmError('server', code, message);
}
