import { z } from 'zod';

import { tl } from '../wave-language';

/**
 * Wave: свои сайты — до пяти внешних ссылок под рукой (кнопка с сеткой в шапке). Правила без базы: название
 * до 40 знаков, ссылка — обычный сайт по http(s), без логина и пароля внутри.
 */

export const SITES_MAX = 5;
export const SITE_NAME_MAX = 40;
export const SITE_URL_MAX = 2048;

export interface IWaveSite {
    id: string;
    name: string;
    url: string;
}

/** Почему ссылка не годится; null — годится. */
export function siteUrlProblem(raw: string): null | string {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return tl('a link like https://example.com', 'ссылка вида https://example.com');
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.'))
        return tl('a link like https://example.com', 'ссылка вида https://example.com');
    // Логин и пароль в ссылке показались бы в подсказке плитки — такие не принимаем.
    if (url.username || url.password)
        return tl('a link without a login and password', 'ссылка без логина и пароля');
    return null;
}

const bodySchema = z.object({
    items: z.array(z.object({ id: z.uuid(), name: z.string(), url: z.string() })),
});

/** Список из окна правки: проверенный или текст ошибки для владельца (номер сайта — с единицы). */
export function parseSites(body: unknown): { error: string } | { items: IWaveSite[] } {
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success)
        return {
            error: tl(
                'The list of sites is not readable. Refresh the page and try again.',
                'Список сайтов не прочитался. Обновите страницу и повторите.',
            ),
        };
    if (parsed.data.items.length > SITES_MAX)
        return {
            error: tl(`Up to ${SITES_MAX} sites.`, `Не больше ${SITES_MAX} сайтов.`),
        };
    const items: IWaveSite[] = [];
    for (const [index, raw] of parsed.data.items.entries()) {
        const label = tl(`Site ${index + 1}`, `Сайт ${index + 1}`);
        const name = raw.name.trim();
        const url = raw.url.trim();
        if (!name || name.length > SITE_NAME_MAX)
            return {
                error: `${label}: ${tl(`a name of 1 to ${SITE_NAME_MAX} characters`, `название — от 1 до ${SITE_NAME_MAX} знаков`)}.`,
            };
        const problem =
            url.length > SITE_URL_MAX
                ? tl('the link is too long', 'слишком длинная ссылка')
                : siteUrlProblem(url);
        if (problem) return { error: `${label}: ${problem}.` };
        items.push({ id: raw.id, name, url });
    }
    if (new Set(items.map((item) => item.id)).size !== items.length)
        return { error: tl('Sites must not repeat.', 'Сайты не должны повторяться.') };
    return { items };
}

/** Сохранённое в настройках — только то, что похоже на сайты (старое или испорченное тихо пропускаем). */
export function storedSites(value: unknown): IWaveSite[] {
    const items = (
        value && typeof value === 'object' ? (value as { items?: unknown }).items : null
    ) as unknown;
    if (!Array.isArray(items)) return [];
    return items
        .filter(
            (item): item is IWaveSite =>
                !!item &&
                typeof item === 'object' &&
                typeof (item as IWaveSite).id === 'string' &&
                typeof (item as IWaveSite).name === 'string' &&
                typeof (item as IWaveSite).url === 'string' &&
                siteUrlProblem((item as IWaveSite).url) === null,
        )
        .slice(0, SITES_MAX);
}
