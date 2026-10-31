import { Prisma } from '@prisma/client';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { tl } from '../wave-language';

/**
 * Wave: иконки провайдеров, как в nodeservice. Панель сама заходит на сайт провайдера, берёт <link rel="icon">
 * (или /favicon.*), а если сайт закрыт или иконки нет — берёт из кэша Google. Иконка хранится у нас, поэтому
 * показывается всегда и не зависит от чужого сервиса. Можно задать свою ссылку на картинку.
 */

const KEY = 'billing.provider-icons';
const FETCH_TIMEOUT_MS = 6_000;
const HTML_MAX_BYTES = 256 * 1024;
const ICON_MAX_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
/** Не нашли иконку — повторяем не чаще раза в 6 часов. */
const RETRY_MS = 6 * 3_600_000;
const FALLBACK = 'https://www.google.com/s2/favicons?sz=64&domain={host}';
const UA = 'Mozilla/5.0 (compatible; WavePanel/1.0)';
const IMAGE_TYPES = new Set([
    'image/svg+xml',
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
    'image/avif',
    'image/bmp',
]);

interface IStoredIcon {
    at: string;
    /** base64 картинки; нет — иконку не нашли. */
    data: null | string;
    /** Своя ссылка на картинку (тогда сайт не сканируем). */
    manualUrl: null | string;
    reason: null | string;
    /** С какого сайта искали — сайт поменяли, ищем заново. */
    siteUrl: null | string;
    sourceUrl: null | string;
    type: null | string;
}

interface IFetched {
    data: Buffer;
    sourceUrl: string;
    type: string;
}

interface IIconResult {
    icon: IFetched | null;
    reason: null | string;
}

type TGetResult =
    | { data: Buffer; finalUrl: URL; ok: true; type: string }
    | { ok: false; reason: string };

export interface IWaveProviderIcon {
    dataUrl: null | string;
    manual: boolean;
    /** Ищем прямо сейчас (в фоне). */
    pending: boolean;
    reason: null | string;
    sourceUrl: null | string;
}

/** «hetzner.com» → «https://hetzner.com». */
export function normalizeSite(value: null | string | undefined): null | string {
    const raw = (value ?? '').trim();
    if (!raw) return null;
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
        return new URL(withScheme).href;
    } catch {
        return null;
    }
}

const dataUrl = (type: null | string, data: null | string) =>
    type && data ? `data:${type};base64,${data}` : null;

export const isGoogleCache = (url: null | string) =>
    Boolean(url && url.startsWith('https://www.google.com/s2/favicons'));

@Injectable()
export class WaveProviderIconsService {
    private readonly logger = new Logger(WaveProviderIconsService.name);
    private readonly running = new Set<string>();

    constructor(private readonly prisma: PrismaService) {}

    /** Превью в окне провайдера — ещё до сохранения. */
    public async preview(siteUrl: string, iconUrl: null | string) {
        const site = normalizeSite(siteUrl);
        if (!site && !iconUrl) {
            return { iconDataUrl: null, sourceUrl: null, reason: tl('No site', 'Нет сайта') };
        }
        const result = iconUrl ? await this.fetchDirect(iconUrl) : await this.fetchSite(site!);
        return {
            iconDataUrl: result.icon
                ? dataUrl(result.icon.type, result.icon.data.toString('base64'))
                : null,
            sourceUrl: result.icon?.sourceUrl ?? null,
            reason: result.reason,
        };
    }

    /** Найти и сохранить иконку провайдера. iconUrl: undefined — оставить как было, null — искать на сайте. */
    public async refresh(uuid: string, iconUrl?: null | string): Promise<IWaveProviderIcon> {
        const provider = await this.prisma.infraProviders.findUnique({
            where: { uuid },
            select: { loginUrl: true, faviconLink: true },
        });
        if (!provider) throw new NotFoundException(tl('Provider not found', 'Провайдер не найден'));
        const stored = await this.read();
        const manualUrl = iconUrl === undefined ? (stored[uuid]?.manualUrl ?? null) : iconUrl;
        const site = normalizeSite(provider.loginUrl ?? provider.faviconLink);
        const entry = await this.fetchEntry(site, manualUrl);
        await this.write({ ...(await this.read()), [uuid]: entry });
        return this.view(entry, false);
    }

    /** Все иконки; у кого иконки нет или сменился сайт — ищем в фоне. */
    public async icons(): Promise<Record<string, IWaveProviderIcon>> {
        const [providers, stored] = await Promise.all([
            this.prisma.infraProviders.findMany({
                select: { uuid: true, loginUrl: true, faviconLink: true },
            }),
            this.read(),
        ]);
        const result: Record<string, IWaveProviderIcon> = {};
        for (const provider of providers) {
            const site = normalizeSite(provider.loginUrl ?? provider.faviconLink);
            const entry = stored[provider.uuid];
            const stale =
                !entry ||
                (!entry.manualUrl && entry.siteUrl !== site) ||
                (!entry.data && Date.now() - Date.parse(entry.at) > RETRY_MS);
            if (stale && (site || entry?.manualUrl)) this.refreshInBackground(provider.uuid);
            result[provider.uuid] = entry
                ? this.view(entry, this.running.has(provider.uuid))
                : {
                      dataUrl: null,
                      sourceUrl: null,
                      manual: false,
                      reason: null,
                      pending: this.running.has(provider.uuid),
                  };
        }
        // Удалённых провайдеров убираем из хранилища.
        const known = new Set(providers.map((provider) => provider.uuid));
        if (Object.keys(stored).some((uuid) => !known.has(uuid))) {
            await this.write(
                Object.fromEntries(Object.entries(stored).filter(([uuid]) => known.has(uuid))),
            );
        }
        return result;
    }

    private refreshInBackground(uuid: string) {
        if (this.running.has(uuid)) return;
        this.running.add(uuid);
        void this.refresh(uuid)
            .catch((error) => this.logger.debug(`provider icon ${uuid}: ${String(error)}`))
            .finally(() => this.running.delete(uuid));
    }

    private view(entry: IStoredIcon, pending: boolean): IWaveProviderIcon {
        return {
            dataUrl: dataUrl(entry.type, entry.data),
            sourceUrl: entry.sourceUrl,
            manual: Boolean(entry.manualUrl),
            reason: entry.reason,
            pending,
        };
    }

    private async fetchEntry(site: null | string, manualUrl: null | string): Promise<IStoredIcon> {
        const result = manualUrl
            ? await this.fetchDirect(manualUrl)
            : site
              ? await this.fetchSite(site)
              : { icon: null, reason: tl('No site', 'Нет сайта') };
        return {
            at: new Date().toISOString(),
            data: result.icon ? result.icon.data.toString('base64') : null,
            type: result.icon?.type ?? null,
            sourceUrl: result.icon?.sourceUrl ?? null,
            manualUrl,
            siteUrl: site,
            reason: result.reason,
        };
    }

    private async read(): Promise<Record<string, IStoredIcon>> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: KEY } });
        const value = row?.value;
        return value && typeof value === 'object' && !Array.isArray(value)
            ? (value as unknown as Record<string, IStoredIcon>)
            : {};
    }

    private async write(value: Record<string, IStoredIcon>) {
        await this.prisma.waveSetting.upsert({
            where: { key: KEY },
            create: { key: KEY, value: value as unknown as Prisma.InputJsonValue },
            update: { value: value as unknown as Prisma.InputJsonValue },
        });
    }

    /** Иконка сайта: <link rel="icon"> из HTML, иначе /favicon.*, иначе кэш Google (хост и родительский домен). */
    private async fetchSite(siteUrl: string): Promise<IIconResult> {
        let url: URL;
        try {
            url = new URL(siteUrl);
        } catch {
            return { icon: null, reason: tl('Invalid site address', 'Некорректный адрес сайта') };
        }
        const allowed = await this.allowed(url);
        if (allowed !== true) return { icon: null, reason: allowed };

        const candidates: URL[] = [];
        const page = await this.get(url, HTML_MAX_BYTES, 'text/html');
        if (page.ok) {
            for (const href of extractIconLinks(page.data.toString('utf8'))) {
                try {
                    candidates.push(new URL(href, page.finalUrl));
                } catch {
                    // Кривой href — пропускаем.
                }
            }
        }
        const base = page.ok ? page.finalUrl : url;
        for (const guess of ['/favicon.ico', '/favicon.svg', '/favicon.png']) {
            candidates.push(new URL(guess, base));
        }
        const seen = new Set<string>();
        for (const candidate of candidates) {
            if (seen.has(candidate.href)) continue;
            seen.add(candidate.href);
            if ((await this.allowed(candidate)) !== true) continue;
            const { icon } = await this.image(candidate);
            if (icon) return { icon, reason: null };
        }
        for (const host of fallbackHosts(url.hostname)) {
            const { icon } = await this.image(
                new URL(FALLBACK.replace('{host}', encodeURIComponent(host))),
            );
            if (icon) return { icon, reason: null };
        }
        const siteReason = page.ok
            ? tl(
                  'the site has no icon link and /favicon.* does not answer',
                  'на сайте нет ссылки на иконку, /favicon.* не отвечает',
              )
            : `${tl('site', 'сайт')}: ${page.reason}`;
        return {
            icon: null,
            reason: `${siteReason}; ${tl('not in the Google cache either', 'в кэше Google тоже нет')}`,
        };
    }

    /** Иконка по своей ссылке: только эта картинка. */
    private async fetchDirect(iconUrl: string): Promise<IIconResult> {
        let url: URL;
        try {
            url = new URL(iconUrl);
        } catch {
            return { icon: null, reason: tl('Invalid link', 'Некорректная ссылка') };
        }
        const allowed = await this.allowed(url);
        if (allowed !== true) return { icon: null, reason: allowed };
        return this.image(url);
    }

    private async image(url: URL): Promise<IIconResult> {
        const res = await this.get(url, ICON_MAX_BYTES, 'image/');
        if (!res.ok) return { icon: null, reason: res.reason };
        if (res.data.length === 0) return { icon: null, reason: tl('empty file', 'пустой файл') };
        const type = normalizeType(res.type, url.pathname);
        if (!IMAGE_TYPES.has(type)) {
            return {
                icon: null,
                reason: `${tl('not an image', 'по ссылке не картинка')} (${type})`,
            };
        }
        if (type === 'image/svg+xml') {
            const clean = sanitizeSvg(res.data.toString('utf8'));
            if (!clean) {
                return {
                    icon: null,
                    reason: tl(
                        'the SVG failed the safety check',
                        'SVG не прошёл проверку безопасности',
                    ),
                };
            }
            return {
                icon: { type, data: Buffer.from(clean, 'utf8'), sourceUrl: url.href },
                reason: null,
            };
        }
        return { icon: { type, data: res.data, sourceUrl: url.href }, reason: null };
    }

    /** Только http(s) и только публичные адреса. */
    private async allowed(url: URL): Promise<string | true> {
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return tl(
                'the link must start with http:// or https://',
                'ссылка должна начинаться с http:// или https://',
            );
        }
        if (url.username || url.password) {
            return tl(
                'links with a login and password are not accepted',
                'ссылка с логином и паролем не принимается',
            );
        }
        return (await resolvesToPublic(url.hostname))
            ? true
            : tl('internal addresses are not allowed', 'внутренние адреса запрещены');
    }

    /** GET с ручными перенаправлениями — каждый переход проверяется заново. */
    private async get(start: URL, maxBytes: number, acceptPrefix: string): Promise<TGetResult> {
        try {
            let url = start;
            let res: null | Response = null;
            for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
                res = await fetch(url, {
                    headers: {
                        'user-agent': UA,
                        accept: acceptPrefix === 'image/' ? 'image/*' : 'text/html,*/*;q=0.5',
                    },
                    redirect: 'manual',
                    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                });
                if (res.status < 300 || res.status > 399) break;
                const location = res.headers.get('location');
                await res.body?.cancel();
                if (!location) {
                    return {
                        ok: false,
                        reason: `${tl('the site answered', 'сайт ответил')} ${res.status}`,
                    };
                }
                let next: URL;
                try {
                    next = new URL(location, url);
                } catch {
                    return {
                        ok: false,
                        reason: tl('bad redirect', 'сайт перенаправляет на некорректный адрес'),
                    };
                }
                if (next.href === url.href || hop === MAX_REDIRECTS) {
                    return {
                        ok: false,
                        reason: tl(
                            'the site redirects in a loop — probably bot protection',
                            'сайт перенаправляет по кругу — похоже, защита от ботов',
                        ),
                    };
                }
                const allowed = await this.allowed(next);
                if (allowed !== true) return { ok: false, reason: allowed };
                url = next;
                res = null;
            }
            if (!res)
                return { ok: false, reason: tl('the site did not answer', 'сайт не ответил') };
            if (!res.ok) {
                await res.body?.cancel();
                return {
                    ok: false,
                    reason: `${tl('the site answered', 'сайт ответил')} ${res.status}`,
                };
            }
            if (!res.body) return { ok: false, reason: tl('empty answer', 'пустой ответ') };
            const type =
                (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
            const typeOk =
                type.startsWith(acceptPrefix) ||
                (acceptPrefix === 'image/' &&
                    (type === 'application/octet-stream' || type === '') &&
                    (url.pathname.endsWith('.ico') || url.pathname.endsWith('.svg')));
            if (!typeOk) {
                await res.body.cancel();
                return {
                    ok: false,
                    reason:
                        acceptPrefix === 'image/'
                            ? `${tl('not an image', 'по ссылке не картинка')} (${type || '—'})`
                            : `${tl('not a page', 'отдаёт не страницу')} (${type || '—'})`,
                };
            }
            const chunks: Buffer[] = [];
            let total = 0;
            for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                total += chunk.length;
                if (total > maxBytes) {
                    if (acceptPrefix === 'image/') {
                        return {
                            ok: false,
                            reason: `${tl('the image is larger than', 'картинка больше')} ${Math.round(maxBytes / 1024)} KB`,
                        };
                    }
                    break;
                }
                chunks.push(Buffer.from(chunk));
            }
            return { ok: true, data: Buffer.concat(chunks), type, finalUrl: url };
        } catch (error) {
            return {
                ok: false,
                reason:
                    (error as Error).name === 'TimeoutError'
                        ? tl('the site did not answer in 6 s', 'сайт не ответил за 6 с')
                        : tl('the site is unavailable', 'сайт недоступен'),
            };
        }
    }
}

/** Литеральные адреса внутренних сетей: панель не должна ходить туда по чужой ссылке. */
function isPrivateHost(host: string): boolean {
    let h = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (
        h === 'localhost' ||
        h.endsWith('.localhost') ||
        h.endsWith('.local') ||
        h.endsWith('.internal')
    ) {
        return true;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped?.[1]) h = mapped[1];
    if (h.startsWith('::ffff:')) return true;
    const version = isIP(h);
    if (version === 4) {
        const [a, b] = h.split('.').map(Number) as [number, number];
        return (
            a === 10 ||
            a === 127 ||
            a === 0 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)
        );
    }
    if (version === 6) {
        return (
            h === '::' ||
            h === '::1' ||
            h.startsWith('fc') ||
            h.startsWith('fd') ||
            h.startsWith('fe80')
        );
    }
    return false;
}

/** Каждый ответ DNS должен быть публичным: имя, ведущее на 10.0.0.1, не пройдёт. */
async function resolvesToPublic(host: string): Promise<boolean> {
    if (isPrivateHost(host)) return false;
    if (isIP(host.replace(/^\[|\]$/g, ''))) return true;
    try {
        const addresses = await lookup(host, { all: true, verbatim: true });
        return addresses.length > 0 && addresses.every((item) => !isPrivateHost(item.address));
    } catch {
        return false;
    }
}

/** Хост и родительский домен: my.aeza.net → aeza.net. */
function fallbackHosts(hostname: string): string[] {
    const host = hostname.toLowerCase().replace(/^www\./, '');
    const out = [host];
    const labels = host.split('.');
    if (labels.length > 2 && !isIP(host)) out.push(labels.slice(-2).join('.'));
    return out;
}

/** href всех <link rel="…icon…">: маленькие иконки раньше apple-touch, SVG в приоритете. */
function extractIconLinks(html: string): string[] {
    const out: { href: string; score: number }[] = [];
    for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
        const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? '';
        if (!/\bicon\b/.test(rel)) continue;
        const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
        if (!href || href.startsWith('data:')) continue;
        const sizes = /\bsizes\s*=\s*["']?(\d+)x/i.exec(tag)?.[1];
        const px = sizes ? Number(sizes) : 0;
        let score = rel.includes('apple') ? 30 : 10;
        score += px ? Math.abs(px - 32) / 8 : 1;
        if (/\.svg(\?|$)/i.test(href)) score -= 5;
        out.push({ href, score });
    }
    return out.sort((a, b) => a.score - b.score).map((item) => item.href);
}

function normalizeType(type: string, pathname: string): string {
    if (type.startsWith('image/')) return type;
    if (pathname.endsWith('.ico')) return 'image/x-icon';
    if (pathname.endsWith('.svg')) return 'image/svg+xml';
    return 'application/octet-stream';
}

/** SVG без активного содержимого: скрипты, обработчики on*, внешние ссылки убираем. */
function sanitizeSvg(source: string): null | string {
    let s = source.replace(/^﻿/, '');
    if (!/<svg[\s>]/i.test(s)) return null;
    s = s.replace(/<!DOCTYPE[^>]*(\[[\s\S]*?\])?[^>]*>/gi, '');
    s = s.replace(/<!ENTITY[^>]*>/gi, '');
    s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '').replace(/<script\b[^>]*\/?>/gi, '');
    s = s.replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '');
    s = s.replace(/<(?:iframe|object|embed|meta|link|base)\b[^>]*>/gi, '');
    s = s.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    s = s.replace(
        /\s+(xlink:href|href)\s*=\s*("\s*(?:javascript|data|https?):[^"]*"|'\s*(?:javascript|data|https?):[^']*')/gi,
        '',
    );
    s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, (match) =>
        /@import|url\s*\(/i.test(match) ? '' : match,
    );
    if (/<script|onload|onerror|javascript:/i.test(s)) return null;
    return s;
}
