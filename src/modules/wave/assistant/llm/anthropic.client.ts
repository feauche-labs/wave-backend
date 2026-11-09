import {
    ILlmClient,
    ILlmCost,
    ILlmMessage,
    ILlmRequest,
    ILlmRoundResult,
    ILlmUsage,
    LlmError,
    parseToolInput,
    TLlmBlock,
    TRUNCATED_INPUT,
} from './llm.types';
import { parseJson, postStream, readSse } from './sse';

/** Anthropic Messages: сам Anthropic и вход в этом формате у шлюзов (для моделей Claude). */
export interface IAnthropicOptions {
    /** Полный адрес …/messages. */
    url: string;
    headers: Record<string, string>;
    costOf?: (usage: ILlmUsage) => ILlmCost | null;
    /** Шлюз сам пишет стоимость в usage.cost (OpenRouter — в долларах): брать её, если пришла. */
    usageCost?: ILlmCost['currency'];
}

/** Версия API: самая старая из действующих — её принимают и Anthropic, и шлюзы. */
export const ANTHROPIC_VERSION = '2023-06-01';

/** Наши сообщения → сообщения Anthropic. Ответы модели этого хода — целиком, с размышлениями и подписями. */
export function toAnthropicMessages(messages: ILlmMessage[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const message of messages) {
        if (message.role === 'assistant') {
            if (Array.isArray(message.native)) {
                out.push({ role: 'assistant', content: message.native });
                continue;
            }
            const content = message.content
                .map((block) =>
                    block.type === 'text'
                        ? { type: 'text', text: block.text }
                        : block.type === 'tool_use'
                          ? {
                                type: 'tool_use',
                                id: block.id,
                                name: block.name,
                                input: block.input ?? {},
                            }
                          : null,
                )
                .filter(Boolean);
            out.push({
                role: 'assistant',
                content: content.length ? content : [{ type: 'text', text: '…' }],
            });
            continue;
        }
        // Результаты инструментов идут первыми, затем текст.
        const results = message.content
            .filter(
                (block): block is Extract<TLlmBlock, { type: 'tool_result' }> =>
                    block.type === 'tool_result',
            )
            .map((block) => ({
                type: 'tool_result',
                tool_use_id: block.toolUseId,
                content: block.content,
                ...(block.isError ? { is_error: true } : {}),
            }));
        const texts = message.content
            .filter((block): block is Extract<TLlmBlock, { type: 'text' }> => block.type === 'text')
            .map((block) => ({ type: 'text', text: block.text }));
        out.push({ role: 'user', content: [...results, ...texts] });
    }
    return out;
}

/**
 * Точка кэша на последнем сообщении: внутри хода модель отвечает в несколько шагов, и каждый следующий шаг
 * читает уже сказанное из кэша (в 10 раз дешевле), а не платит за него заново.
 */
function withCachePoint(messages: Record<string, unknown>[]): Record<string, unknown>[] {
    const last = messages.at(-1);
    if (!last || !Array.isArray(last.content) || !last.content.length) return messages;
    const content = [...(last.content as Record<string, unknown>[])];
    const tail = content.at(-1);
    if (
        !tail ||
        typeof tail !== 'object' ||
        tail.type === 'thinking' ||
        tail.type === 'redacted_thinking'
    )
        return messages;
    content[content.length - 1] = { ...tail, cache_control: { type: 'ephemeral' } };
    return [...messages.slice(0, -1), { ...last, content }];
}

export class AnthropicClient implements ILlmClient {
    constructor(private readonly options: IAnthropicOptions) {}

    async round(request: ILlmRequest): Promise<ILlmRoundResult> {
        const tools = request.tools.map((tool, position) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters,
            // Точка кэша на последнем инструменте: подсказка и инструменты одинаковы от вопроса к вопросу.
            ...(position === request.tools.length - 1
                ? { cache_control: { type: 'ephemeral' } }
                : {}),
        }));
        const body = {
            model: request.model,
            max_tokens: request.maxOutputTokens,
            stream: true,
            // Неизменная часть подсказки — с точкой кэша, время и память — после неё.
            system: [
                { type: 'text', text: request.system.stable, cache_control: { type: 'ephemeral' } },
                ...(request.system.dynamic ? [{ type: 'text', text: request.system.dynamic }] : []),
            ],
            messages: withCachePoint(toAnthropicMessages(request.messages)),
            ...(tools.length ? { tools, tool_choice: { type: 'auto' } } : {}),
        };
        const response = await postStream(
            this.options.url,
            this.options.headers,
            body,
            request.signal,
        );

        const blocks: Record<string, unknown>[] = [];
        const partialJson = new Map<number, string>();
        const usage: ILlmUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        let stopReason: null | string = null;
        // OpenRouter отдаёт номер генерации заголовком — по нему потом спрашивается точная стоимость.
        let requestId: null | string = response.headers.get('x-generation-id');
        let reportedCost: null | number = null;
        const costFrom = (raw: Record<string, unknown>) => {
            if (this.options.usageCost && typeof raw.cost === 'number' && Number.isFinite(raw.cost))
                reportedCost = raw.cost;
        };
        for await (const event of readSse(response, request.signal)) {
            const data = parseJson(event.data);
            if (!data) continue;
            const type = typeof data.type === 'string' ? data.type : event.event;
            if (type === 'error') throw streamError(data.error);
            if (type === 'message_start') {
                const message = (data.message ?? {}) as Record<string, unknown>;
                if (!requestId && typeof message.id === 'string' && message.id)
                    requestId = message.id;
                applyUsage(usage, (message.usage ?? {}) as Record<string, unknown>);
                costFrom((message.usage ?? {}) as Record<string, unknown>);
            } else if (type === 'content_block_start') {
                const index = Number(data.index);
                const block = { ...((data.content_block ?? {}) as Record<string, unknown>) };
                if (block.type === 'tool_use') block.input = {};
                blocks[index] = block;
            } else if (type === 'content_block_delta') {
                const index = Number(data.index);
                const delta = (data.delta ?? {}) as Record<string, unknown>;
                const block = blocks[index] ?? (blocks[index] = {});
                if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                    block.text = `${typeof block.text === 'string' ? block.text : ''}${delta.text}`;
                    request.onText(delta.text);
                } else if (
                    delta.type === 'input_json_delta' &&
                    typeof delta.partial_json === 'string'
                ) {
                    partialJson.set(index, `${partialJson.get(index) ?? ''}${delta.partial_json}`);
                } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                    block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${delta.thinking}`;
                } else if (
                    delta.type === 'signature_delta' &&
                    typeof delta.signature === 'string'
                ) {
                    block.signature = delta.signature;
                }
            } else if (type === 'content_block_stop') {
                const index = Number(data.index);
                const block = blocks[index];
                if (block?.type === 'tool_use' && partialJson.has(index))
                    block.input = parseToolInput(partialJson.get(index));
            } else if (type === 'message_delta') {
                const delta = (data.delta ?? {}) as Record<string, unknown>;
                if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason;
                applyUsage(usage, (data.usage ?? {}) as Record<string, unknown>);
                costFrom((data.usage ?? {}) as Record<string, unknown>);
            }
        }

        const native = blocks.filter(Boolean);
        const truncated =
            stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded';
        const result: TLlmBlock[] = [];
        for (const block of native) {
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim())
                result.push({ type: 'text', text: block.text });
            if (block.type === 'tool_use')
                result.push({
                    type: 'tool_use',
                    id: String(block.id ?? ''),
                    name: String(block.name ?? ''),
                    input: truncated ? TRUNCATED_INPUT : (block.input ?? {}),
                });
        }
        const hasTools = result.some((block) => block.type === 'tool_use');
        return {
            blocks: result,
            native,
            stop: hasTools
                ? 'tool_use'
                : truncated
                  ? 'length'
                  : stopReason === 'refusal'
                    ? 'refusal'
                    : 'end',
            usage,
            cost:
                reportedCost !== null && this.options.usageCost
                    ? { amount: reportedCost, currency: this.options.usageCost }
                    : this.options.costOf
                      ? this.options.costOf(usage)
                      : null,
            limits: null,
            requestId,
        };
    }
}

/**
 * Счётчики Anthropic: input_tokens — без кэша, кэш отдельно. Приводим к общему виду: input — всё, что ушло
 * в модель, из него cacheRead прочитано из кэша и cacheWrite записано в кэш. Числа в message_delta — накопленные.
 */
function applyUsage(target: ILlmUsage, raw: Record<string, unknown>) {
    const number = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : null;
    const input = number(raw.input_tokens);
    const read = number(raw.cache_read_input_tokens);
    const write = number(raw.cache_creation_input_tokens);
    const output = number(raw.output_tokens);
    if (read !== null) target.cacheRead = read;
    if (write !== null) target.cacheWrite = write;
    if (input !== null) target.input = input + target.cacheRead + target.cacheWrite;
    if (output !== null) target.output = output;
}

function streamError(error: unknown): LlmError {
    const value = (error ?? {}) as Record<string, unknown>;
    const type = typeof value.type === 'string' ? value.type : 'api_error';
    const message = typeof value.message === 'string' ? value.message : type;
    if (type === 'overloaded_error') return new LlmError('overloaded', 529, message);
    if (type === 'rate_limit_error') return new LlmError('rate', 429, message);
    if (type === 'authentication_error' || type === 'permission_error')
        return new LlmError('auth', 401, message);
    if (type === 'billing_error') return new LlmError('money', 402, message);
    if (type === 'not_found_error') return new LlmError('model', 404, message);
    if (type === 'invalid_request_error') return new LlmError('bad_request', 400, message);
    return new LlmError('server', 500, message);
}
