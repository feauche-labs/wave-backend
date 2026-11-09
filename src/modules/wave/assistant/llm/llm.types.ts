/**
 * Общий вид обмена с моделью для всех провайдеров. Каждый клиент переводит его в свой формат (Chat Completions,
 * Anthropic Messages, Responses) и обратно.
 */

export type TLlmBlock =
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
    | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

export interface ILlmMessage {
    role: 'assistant' | 'user';
    content: TLlmBlock[];
    /**
     * Ответ модели в её родном виде. Внутри одного хода уходит обратно как есть: в нём размышления модели, их
     * подписи и служебные поля, без которых провайдер отказывает в следующем шаге.
     */
    native?: unknown;
}

export interface ILlmTool {
    name: string;
    description: string;
    /** JSON Schema объекта параметров. */
    parameters: Record<string, unknown>;
}

export interface ILlmUsage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

/** Сколько израсходовано лимита подписки (в процентах) и когда он обновится. */
export interface ILlmLimits {
    primaryPercent: null | number;
    primaryWindowMinutes: null | number;
    primaryResetAt: null | string;
    secondaryPercent: null | number;
    secondaryWindowMinutes: null | number;
    secondaryResetAt: null | string;
}

export interface ILlmCost {
    amount: number;
    currency: 'RUB' | 'USD';
}

export interface ILlmRoundResult {
    /** Текст и вызовы инструментов по порядку. */
    blocks: TLlmBlock[];
    native: unknown;
    stop: 'end' | 'length' | 'refusal' | 'tool_use';
    usage: ILlmUsage;
    /** Стоимость шага, если провайдер сообщил её сам. */
    cost: ILlmCost | null;
    limits: ILlmLimits | null;
    /** Номер запроса у провайдера: по нему zveno отдаёт точную стоимость после ответа. */
    requestId?: null | string;
}

/** Подсказка: stable одинакова от вопроса к вопросу (кэшируется у провайдера), dynamic — время, память. */
export interface ILlmSystem {
    stable: string;
    dynamic: string;
}

export const systemText = (system: ILlmSystem) =>
    [system.stable, system.dynamic].filter(Boolean).join('\n\n');

export interface ILlmRequest {
    model: string;
    system: ILlmSystem;
    messages: ILlmMessage[];
    tools: ILlmTool[];
    maxOutputTokens: number;
    signal: AbortSignal;
    /** Кусок текста ответа — сразу, как пришёл. */
    onText: (delta: string) => void;
}

export interface ILlmClient {
    round(request: ILlmRequest): Promise<ILlmRoundResult>;
}

export type TLlmErrorKind =
    | 'aborted'
    | 'auth'
    | 'bad_request'
    | 'model'
    | 'money'
    | 'network'
    | 'overloaded'
    | 'rate'
    | 'region'
    | 'server'
    | 'subscription'
    | 'timeout';

/** Сбой провайдера: kind — что показать владельцу, detail — кусок ответа провайдера для журнала. */
export class LlmError extends Error {
    constructor(
        public readonly kind: TLlmErrorKind,
        public readonly status: null | number,
        public readonly detail: string,
        public readonly retryAfterMs: null | number = null,
    ) {
        super(`${kind}${status ? ` ${status}` : ''}: ${detail.slice(0, 300)}`);
    }
}

export const emptyUsage = (): ILlmUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** Вызов инструмента оборвался на пределе длины — аргументы неполные, выполнять нельзя. */
export const TRUNCATED_INPUT = { __truncated: true } as const;

/** Аргументы инструмента из строки JSON: пусто — {}, не разобралось — помечаем оборванными. */
export function parseToolInput(raw: unknown): unknown {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string' || !raw.trim()) return {};
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        return TRUNCATED_INPUT;
    }
}

/** Секунды из заголовка Retry-After (число или дата). */
export function retryAfterMs(header: null | string): null | number {
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(header);
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** Ошибка по коду ответа: что сказать владельцу. Текст провайдера уточняет случай (регион, модель, деньги). */
export function errorFromStatus(status: number, body: string, retryAfter: null | string): LlmError {
    const text = body.toLowerCase();
    const wait = retryAfterMs(retryAfter);
    if (status === 401) return new LlmError('auth', status, body);
    if (status === 402) return new LlmError('money', status, body);
    if (status === 403) {
        if (/region|country|territor|unsupported_country|not available in your/.test(text))
            return new LlmError('region', status, body);
        if (/model_not_allowed|model/.test(text)) return new LlmError('model', status, body);
        return new LlmError('auth', status, body);
    }
    if (status === 404) return new LlmError('model', status, body);
    if (status === 408 || status === 504) return new LlmError('timeout', status, body);
    if (status === 429) {
        if (/usage_limit|usage limit|limit_reached|plan limit/.test(text))
            return new LlmError('subscription', status, body, wait);
        if (/insufficient|balance|credit|quota|billing/.test(text))
            return new LlmError('money', status, body);
        return new LlmError('rate', status, body, wait);
    }
    if (status === 529 || status === 503) return new LlmError('overloaded', status, body, wait);
    if (status >= 500) return new LlmError('server', status, body, wait);
    if (
        /model/.test(text) &&
        /not found|does not exist|unknown|invalid model|not supported/.test(text)
    )
        return new LlmError('model', status, body);
    if (/insufficient|balance|credit/.test(text)) return new LlmError('money', status, body);
    return new LlmError('bad_request', status, body);
}

/** Сетевой сбой fetch: обрыв, таймаут, отмена владельцем. */
export function errorFromFetch(error: unknown, signal: AbortSignal): LlmError {
    if (signal.aborted) return new LlmError('aborted', null, 'stopped');
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (/timeout|timed out/i.test(message)) return new LlmError('timeout', null, message);
    return new LlmError('network', null, message);
}
