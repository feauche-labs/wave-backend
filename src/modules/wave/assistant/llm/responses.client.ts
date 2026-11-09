import {
    ILlmClient,
    ILlmCost,
    ILlmLimits,
    ILlmMessage,
    ILlmRequest,
    ILlmRoundResult,
    ILlmUsage,
    LlmError,
    parseToolInput,
    systemText,
    TLlmBlock,
    TRUNCATED_INPUT,
} from './llm.types';
import { parseJson, postStream, readSse } from './sse';

/** OpenAI Responses: OpenAI по ключу и подписка ChatGPT (другой адрес и заголовки, тот же формат). */
export interface IResponsesOptions {
    /** Полный адрес …/responses. */
    url: string;
    headers: () => Promise<Record<string, string>> | Record<string, string>;
    /** Дополнительные поля тела. */
    extraBody?: Record<string, unknown>;
    /** Не слать предел длины ответа (подписка его не принимает). */
    noMaxOutput?: boolean;
    costOf?: (usage: ILlmUsage) => ILlmCost | null;
    /** Остаток лимита подписки — из заголовков ответа. */
    limitsOf?: (headers: Headers) => ILlmLimits | null;
}

/**
 * Элементы ответа модели уходят обратно без id: ответы не хранятся у OpenAI (store: false), и ссылка на id
 * дала бы «Item not found». Размышления модели передаются зашифрованными (encrypted_content).
 */
function replayItem(item: unknown): unknown {
    if (!item || typeof item !== 'object') return item;
    const { id: _id, status: _status, ...rest } = item as Record<string, unknown>;
    return rest;
}

const textOf = (blocks: TLlmBlock[]) =>
    blocks
        .filter((block): block is Extract<TLlmBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n');

/** Наши сообщения → элементы input. */
export function toResponsesInput(messages: ILlmMessage[]): unknown[] {
    const out: unknown[] = [];
    for (const message of messages) {
        if (message.role === 'assistant') {
            if (Array.isArray(message.native)) {
                out.push(...message.native.map(replayItem));
                continue;
            }
            const text = textOf(message.content);
            if (text) out.push({ role: 'assistant', content: text });
            for (const block of message.content)
                if (block.type === 'tool_use')
                    out.push({
                        type: 'function_call',
                        call_id: block.id,
                        name: block.name,
                        arguments: JSON.stringify(block.input ?? {}),
                    });
            continue;
        }
        for (const block of message.content)
            if (block.type === 'tool_result')
                out.push({
                    type: 'function_call_output',
                    call_id: block.toolUseId,
                    output: block.content,
                });
        const text = textOf(message.content);
        if (text) out.push({ role: 'user', content: text });
    }
    return out;
}

export class ResponsesClient implements ILlmClient {
    constructor(private readonly options: IResponsesOptions) {}

    async round(request: ILlmRequest): Promise<ILlmRoundResult> {
        const body = {
            model: request.model,
            instructions: systemText(request.system),
            input: toResponsesInput(request.messages),
            stream: true,
            store: false,
            include: ['reasoning.encrypted_content'],
            ...(this.options.noMaxOutput ? {} : { max_output_tokens: request.maxOutputTokens }),
            ...(request.tools.length
                ? {
                      tools: request.tools.map((tool) => ({
                          type: 'function',
                          name: tool.name,
                          description: tool.description,
                          parameters: tool.parameters,
                          strict: false,
                      })),
                      tool_choice: 'auto',
                      parallel_tool_calls: true,
                  }
                : {}),
            ...this.options.extraBody,
        };
        const headers = await this.options.headers();
        const response = await postStream(this.options.url, headers, body, request.signal);
        const limits = this.options.limitsOf ? this.options.limitsOf(response.headers) : null;

        const items = new Map<number, Record<string, unknown>>();
        let final: null | Record<string, unknown> = null;
        for await (const event of readSse(response, request.signal)) {
            const data = parseJson(event.data);
            if (!data) continue;
            const type = typeof data.type === 'string' ? data.type : event.event;
            if (type === 'response.output_text.delta' && typeof data.delta === 'string') {
                request.onText(data.delta);
            } else if (
                type === 'response.output_item.done' &&
                data.item &&
                typeof data.item === 'object'
            ) {
                items.set(
                    Number(data.output_index ?? items.size),
                    data.item as Record<string, unknown>,
                );
            } else if (type === 'response.completed' || type === 'response.incomplete') {
                final = (data.response ?? {}) as Record<string, unknown>;
            } else if (type === 'response.failed') {
                const failed = (data.response ?? {}) as Record<string, unknown>;
                throw responseError(failed.error);
            } else if (type === 'error') {
                throw responseError(data.error ?? data);
            }
        }

        const output =
            final && Array.isArray(final.output) && final.output.length
                ? (final.output as Record<string, unknown>[])
                : [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
        const incomplete =
            final?.status === 'incomplete' &&
            (final.incomplete_details as Record<string, unknown> | undefined)?.reason ===
                'max_output_tokens';

        const blocks: TLlmBlock[] = [];
        for (const item of output) {
            if (item.type === 'message' && Array.isArray(item.content)) {
                const text = (item.content as Record<string, unknown>[])
                    .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
                    .map((part) => part.text as string)
                    .join('');
                if (text.trim()) blocks.push({ type: 'text', text });
            }
            if (item.type === 'function_call')
                blocks.push({
                    type: 'tool_use',
                    id: String(item.call_id ?? item.id ?? ''),
                    name: String(item.name ?? ''),
                    input: incomplete ? TRUNCATED_INPUT : parseToolInput(item.arguments),
                });
        }
        const usage = usageOf((final?.usage ?? {}) as Record<string, unknown>);
        const hasTools = blocks.some((block) => block.type === 'tool_use');
        return {
            blocks,
            native: output,
            stop: hasTools ? 'tool_use' : incomplete ? 'length' : 'end',
            usage,
            cost: this.options.costOf ? this.options.costOf(usage) : null,
            limits,
        };
    }
}

function usageOf(raw: Record<string, unknown>): ILlmUsage {
    const number = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? value : 0;
    const details = (raw.input_tokens_details ?? {}) as Record<string, unknown>;
    return {
        input: number(raw.input_tokens),
        output: number(raw.output_tokens),
        cacheRead: number(details.cached_tokens),
        cacheWrite: number(details.cache_write_tokens),
    };
}

function responseError(error: unknown): LlmError {
    const value = (error ?? {}) as Record<string, unknown>;
    const code =
        typeof value.code === 'string'
            ? value.code
            : typeof value.type === 'string'
              ? value.type
              : '';
    const message = typeof value.message === 'string' ? value.message : JSON.stringify(value);
    if (/usage_limit|usage_not_included/.test(code))
        return new LlmError('subscription', 429, message);
    if (/insufficient_quota|billing/.test(code)) return new LlmError('money', 429, message);
    if (/rate_limit/.test(code)) return new LlmError('rate', 429, message);
    if (/model_not_found|unsupported_model/.test(code)) return new LlmError('model', 404, message);
    if (/invalid_api_key|unauthorized|token/.test(code)) return new LlmError('auth', 401, message);
    if (/server_error|overloaded/.test(code)) return new LlmError('overloaded', 503, message);
    if (/context_length|invalid/.test(code)) return new LlmError('bad_request', 400, message);
    return new LlmError('server', null, message);
}
