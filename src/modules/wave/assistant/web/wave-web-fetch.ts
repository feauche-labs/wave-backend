import type { IncomingMessage } from 'node:http';

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { isPrivateHost, PRIVATE_ADDRESS_CODE, publicLookup } from '../../wave-public-address';

/**
 * Wave: скачать страницу для ассистента. Только GET: без тела, без cookie, без входа на сайт — ассистент читает и
 * ничего не отправляет. Только публичные адреса (проверка в момент соединения), порты 80 и 443, каждое
 * перенаправление проверяется заново, размер и время ограничены.
 */

export const WEB_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 WaveAssistant/1.0';

export interface IWebFile {
    /** Адрес после перенаправлений. */
    url: URL;
    /** Тип без параметров: text/html, application/json… */
    type: string;
    text: string;
    /** Файл больше предела — прочитано начало. */
    truncated: boolean;
}

export type TWebFetch = { ok: false; reason: string } | { ok: true; file: IWebFile };

interface IWebGetOptions {
    maxBytes: number;
    accept: string;
    headers?: Record<string, string>;
}

/** Почему по этому адресу не идём; null — можно. */
export function webUrlProblem(url: URL): null | string {
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        return 'открываются только ссылки http:// и https://';
    if (url.username || url.password) return 'ссылки с логином и паролем не открываются';
    if (url.port && url.port !== '80' && url.port !== '443')
        return 'открываются только обычные порты сайтов (80 и 443)';
    if (isPrivateHost(url.hostname)) return 'адрес ведёт во внутреннюю сеть — такие не открываются';
    return null;
}

function failureText(error: unknown): string {
    const code = (error as { code?: string } | null)?.code ?? '';
    const name = (error as { name?: string } | null)?.name ?? '';
    if (code === PRIVATE_ADDRESS_CODE)
        return 'адрес сайта ведёт во внутреннюю сеть — такие не открываются';
    if (name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR')
        return `сайт не ответил за ${WEB_TIMEOUT_MS / 1000} с`;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA')
        return 'такого сайта нет — адрес не находится';
    if (code === 'ECONNREFUSED') return 'сайт не принимает подключения';
    if (code === 'ECONNRESET' || code === 'EPIPE') return 'сайт оборвал соединение';
    if (code.startsWith('ERR_TLS') || /CERT|SSL/i.test(code)) return 'у сайта неверный сертификат';
    if (code.startsWith('Z_')) return 'сайт прислал повреждённые данные';
    return 'сайт недоступен';
}

function statusText(status: number): string {
    if (status === 401 || status === 403)
        return `сайт не пускает (ответ ${status}) — нужен вход или стоит защита от ботов`;
    if (status === 404 || status === 410) return `такой страницы нет (ответ ${status})`;
    if (status === 429) return 'сайт ограничил частоту запросов (ответ 429) — попробуйте позже';
    if (status >= 500) return `сайт сломался на своей стороне (ответ ${status})`;
    return `сайт ответил ${status}`;
}

function requestOnce(
    url: URL,
    options: IWebGetOptions,
    signal: AbortSignal,
): Promise<IncomingMessage> {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const req = send(
            url,
            {
                method: 'GET',
                headers: {
                    'user-agent': UA,
                    accept: options.accept,
                    'accept-language': 'ru,en;q=0.8',
                    'accept-encoding': 'gzip, deflate, br',
                    ...options.headers,
                },
                lookup: publicLookup,
                // Своё соединение на каждый запрос: адрес проверяется при каждом подключении.
                agent: false,
                signal,
            },
            resolve,
        );
        req.on('error', reject);
        req.end();
    });
}

async function readBody(
    res: IncomingMessage,
    maxBytes: number,
): Promise<{ body: Buffer; truncated: boolean }> {
    const encoding = String(res.headers['content-encoding'] ?? '')
        .trim()
        .toLowerCase();
    const stream =
        encoding === 'gzip' || encoding === 'x-gzip'
            ? res.pipe(createGunzip())
            : encoding === 'br'
              ? res.pipe(createBrotliDecompress())
              : encoding === 'deflate'
                ? res.pipe(createInflate())
                : res;
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    try {
        // Предел — по распакованным данным: «архивная бомба» не раздует память.
        for await (const chunk of stream as AsyncIterable<Buffer>) {
            const left = maxBytes - total;
            if (chunk.length >= left) {
                chunks.push(chunk.subarray(0, left));
                truncated = chunk.length > left;
                total = maxBytes;
                if (truncated) break;
                continue;
            }
            chunks.push(chunk);
            total += chunk.length;
        }
    } finally {
        res.destroy();
    }
    return { body: Buffer.concat(chunks), truncated };
}

function decodeBody(body: Buffer, contentType: string, type: string): string {
    let label = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ?? null;
    if (!label && (type.includes('html') || type.includes('xml'))) {
        const head = body.subarray(0, 4096).toString('latin1');
        label =
            /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] ??
            /<\?xml[^>]+encoding\s*=\s*["']([\w.:-]+)/i.exec(head)?.[1] ??
            null;
    }
    try {
        return new TextDecoder(label ?? 'utf-8').decode(body);
    } catch {
        return new TextDecoder('utf-8').decode(body);
    }
}

/** GET с ручными перенаправлениями: каждый переход проверяется заново. */
export async function webGet(start: URL, options: IWebGetOptions): Promise<TWebFetch> {
    const signal = AbortSignal.timeout(WEB_TIMEOUT_MS);
    let url = start;
    for (let hop = 0; ; hop += 1) {
        const problem = webUrlProblem(url);
        if (problem) return { ok: false, reason: problem };
        let res: IncomingMessage;
        try {
            res = await requestOnce(url, options, signal);
        } catch (error) {
            return { ok: false, reason: failureText(signal.aborted ? signal.reason : error) };
        }
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (hop >= MAX_REDIRECTS)
                return {
                    ok: false,
                    reason: 'сайт перенаправляет по кругу — похоже, защита от ботов',
                };
            try {
                url = new URL(res.headers.location, url);
            } catch {
                return { ok: false, reason: 'сайт перенаправляет на некорректный адрес' };
            }
            continue;
        }
        if (status < 200 || status >= 300) {
            res.resume();
            return { ok: false, reason: statusText(status) };
        }
        const contentType = String(res.headers['content-type'] ?? '');
        const type = contentType.split(';')[0]!.trim().toLowerCase();
        try {
            const { body, truncated } = await readBody(res, options.maxBytes);
            return {
                ok: true,
                file: { url, type, text: decodeBody(body, contentType, type), truncated },
            };
        } catch (error) {
            return { ok: false, reason: failureText(signal.aborted ? signal.reason : error) };
        }
    }
}
