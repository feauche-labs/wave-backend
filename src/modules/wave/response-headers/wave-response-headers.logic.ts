import { z } from 'zod';

import { tl } from '../wave-language';

/**
 * Wave: выключенные заголовки ответа подписки. Ремна знает только включённые (customResponseHeaders) и отдаёт их
 * все; выключенные лежат у нас отдельно и с подпиской не уходят — их можно включить обратно, не вспоминая значение.
 */

export const DISABLED_HEADERS_MAX = 100;
export const HEADER_NAME_MAX = 256;
export const HEADER_VALUE_MAX = 16_384;

// Как у Ремны в окне заголовков: имя — токен по RFC 9110.
const HEADER_NAME_REGEX = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

const bodySchema = z.object({ headers: z.record(z.string(), z.string()) });

/** Сохранённое значение — как есть, лишнее и битое молча отбрасываем. */
export function storedDisabledHeaders(value: unknown): Record<string, string> {
    const parsed = bodySchema.safeParse(value);
    if (!parsed.success) return {};
    return Object.fromEntries(
        Object.entries(parsed.data.headers).filter(([key]) => HEADER_NAME_REGEX.test(key)),
    );
}

/** Список из панели: проверенный (имена строчными, как хранит Ремна) или текст ошибки для владельца. */
export function parseDisabledHeaders(
    body: unknown,
): { error: string } | { headers: Record<string, string> } {
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success)
        return {
            error: tl(
                'The list of disabled headers is not readable. Refresh the page and try again.',
                'Список выключенных заголовков не прочитался. Обновите страницу и повторите.',
            ),
        };
    const entries = Object.entries(parsed.data.headers);
    if (entries.length > DISABLED_HEADERS_MAX)
        return {
            error: tl(
                `Up to ${DISABLED_HEADERS_MAX} disabled headers.`,
                `Не больше ${DISABLED_HEADERS_MAX} выключенных заголовков.`,
            ),
        };
    const headers: Record<string, string> = {};
    for (const [rawKey, value] of entries) {
        const key = rawKey.trim().toLowerCase();
        if (!key || key.length > HEADER_NAME_MAX || !HEADER_NAME_REGEX.test(key))
            return {
                error: tl(
                    `Invalid header name: ${rawKey}`,
                    `Недопустимое имя заголовка: ${rawKey}`,
                ),
            };
        if (value.length > HEADER_VALUE_MAX)
            return {
                error: tl(
                    `The value of "${key}" is too long.`,
                    `Значение заголовка «${key}» слишком длинное.`,
                ),
            };
        headers[key] = value;
    }
    return { headers };
}
