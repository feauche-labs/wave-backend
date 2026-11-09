import { errorFromFetch, errorFromStatus, LlmError } from './llm.types';

export interface ISseEvent {
    event: null | string;
    data: string;
}

/** Сколько ждём первого ответа и паузы между кусками потока: модель может думать долго, но не вечно. */
const CONNECT_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 180_000;

/**
 * POST с потоком ответа (text/event-stream). Код не 2xx — ошибка с текстом провайдера; соединение и тишину
 * ограничиваем по времени; отмена владельцем обрывает запрос сразу.
 */
export async function postStream(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal,
): Promise<Response> {
    const connect = AbortSignal.timeout(CONNECT_TIMEOUT_MS);
    let response: Response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'text/event-stream',
                ...headers,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.any([signal, connect]),
        });
    } catch (error) {
        throw errorFromFetch(error, signal);
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw errorFromStatus(
            response.status,
            text.slice(0, 2000),
            response.headers.get('retry-after'),
        );
    }
    if (!response.body) throw new LlmError('server', response.status, 'empty body');
    return response;
}

/**
 * События SSE из тела ответа. Комментарии («: OPENROUTER PROCESSING») пропускаем; строки data: одного события
 * склеиваем через перевод строки. Тишина дольше IDLE_TIMEOUT_MS — обрыв.
 */
export async function* readSse(response: Response, signal: AbortSignal): AsyncGenerator<ISseEvent> {
    const body = response.body;
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let idle: NodeJS.Timeout | null = null;
    const abort = () => {
        void reader.cancel().catch(() => undefined);
    };
    const arm = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(abort, IDLE_TIMEOUT_MS);
    };
    signal.addEventListener('abort', abort, { once: true });
    arm();
    try {
        for (;;) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try {
                chunk = await reader.read();
            } catch (error) {
                throw errorFromFetch(error, signal);
            }
            if (signal.aborted) throw new LlmError('aborted', null, 'stopped');
            if (chunk.done) break;
            arm();
            buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n?/g, '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary >= 0) {
                const raw = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const event = parseEvent(raw);
                if (event) yield event;
                boundary = buffer.indexOf('\n\n');
            }
        }
        const rest = parseEvent(buffer.trim());
        if (rest) yield rest;
    } finally {
        if (idle) clearTimeout(idle);
        signal.removeEventListener('abort', abort);
        reader.releaseLock();
    }
}

function parseEvent(raw: string): ISseEvent | null {
    if (!raw) return null;
    let event: null | string = null;
    const data: string[] = [];
    for (const line of raw.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
    }
    if (!data.length) return null;
    return { event, data: data.join('\n') };
}

/** JSON из data: события; не JSON — null (такие события пропускаем). */
export function parseJson(data: string): null | Record<string, unknown> {
    try {
        const value = JSON.parse(data) as unknown;
        return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}
