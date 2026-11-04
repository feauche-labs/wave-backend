import { isIP } from 'node:net';

import { Injectable } from '@nestjs/common';

/**
 * Wave: проверка TCP-порта через Check-Host (как в nodeservice) — открывается ли адрес из России и из других стран.
 * Ключ не нужен. Не больше двух проверок одновременно, одна и та же цель — одна проверка. Подробности по каждой
 * точке (город, ответила ли, за сколько) — для окна проверки и истории.
 */

export type TWaveTcpVerdict =
    | 'port_unreachable'
    | 'reachable'
    | 'russia_partial'
    | 'russia_unreachable'
    | 'unknown';

/** Почему точка не соединилась — словами Check-Host, сведёнными к четырём случаям. */
export type TWaveTcpPointError = 'other' | 'refused' | 'timeout' | 'unreachable';

export interface IWaveTcpPoint {
    city: null | string;
    /** Код страны точки: ru, de, nl… */
    country: string;
    countryName: null | string;
    error: null | TWaveTcpPointError;
    /** Время соединения, мс. */
    ms: null | number;
    /** null — точка не успела ответить. */
    ok: boolean | null;
}

export interface IWaveTcpReport {
    /** Проверка не состоялась: not_public, not_enough_points, limit_exceeded, not_started, unavailable… */
    error: null | string;
    foreignOk: number;
    foreignTotal: number;
    link: null | string;
    points: IWaveTcpPoint[];
    port: number;
    ruOk: number;
    ruTotal: number;
    verdict: TWaveTcpVerdict;
}

/** Публичный адрес: не локальная сеть, не служебные диапазоны. */
export function publicIp(value: string): boolean {
    if (!isIP(value)) return false;
    if (isIP(value) === 6) return /^(2|3)/i.test(value);
    const [a = 0, b = 0] = value.split('.').map(Number);
    return !(
        a === 0 ||
        a === 10 ||
        a === 127 ||
        a >= 224 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19))
    );
}

/** Адрес, который можно отдать Check-Host: публичный IP или настоящий домен (не .local, не .internal…). */
export function checkableAddress(value: string): boolean {
    if (isIP(value)) return publicIp(value);
    const host = value.trim().toLowerCase();
    if (host.length > 253 || !/^(?=.*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return false;
    if (host.split('.').some((label) => !label || label.startsWith('-') || label.endsWith('-')))
        return false;
    return !/\.(local|localhost|internal|lan|home|arpa)$/.test(host);
}

export const targetOf = (address: string, port: number) =>
    `${isIP(address) === 6 ? `[${address}]` : address.trim().toLowerCase()}:${port}`;

/**
 * Итог по ответившим точкам (те, что не успели, не считаем), если их хватает: две в России и две в других странах
 * (из разных стран). Правило nodeservice.
 */
export function classify(points: Pick<IWaveTcpPoint, 'country' | 'ok'>[]): TWaveTcpVerdict {
    const rows = points.filter((row) => row.ok !== null);
    const ru = rows.filter((row) => row.country === 'ru');
    const foreign = rows.filter((row) => row.country !== 'ru');
    if (ru.length < 2 || new Set(foreign.map((row) => row.country)).size < 2) return 'unknown';
    if (ru.every((row) => !row.ok) && foreign.every((row) => row.ok)) return 'russia_unreachable';
    if (rows.every((row) => !row.ok)) return 'port_unreachable';
    if (ru.every((row) => row.ok) && foreign.some((row) => row.ok)) return 'reachable';
    if (foreign.every((row) => row.ok) && ru.some((row) => row.ok)) return 'russia_partial';
    return 'unknown';
}

/** «Connection timed out», «Connection refused», «No route to host» — к четырём случаям. */
export function pointError(raw: string): TWaveTcpPointError {
    const text = raw.toLowerCase();
    if (text.includes('timed out') || text.includes('timeout')) return 'timeout';
    if (text.includes('refused')) return 'refused';
    if (text.includes('unreachable') || text.includes('no route')) return 'unreachable';
    return 'other';
}

/**
 * Ответ точки из /check-result: [{time, address}] — соединилась; [{error}] — не смогла; null — ещё проверяет.
 * meta — описание точки из /check-tcp: [код страны, страна, город, ip, ASN].
 */
export function pointOf(meta: unknown, items: unknown): IWaveTcpPoint {
    const info = Array.isArray(meta) ? meta : [];
    const text = (index: number) =>
        typeof info[index] === 'string' && info[index] ? (info[index] as string) : null;
    const leg = Array.isArray(items) ? (items[0] as unknown) : null;
    const obj = leg && typeof leg === 'object' ? (leg as Record<string, unknown>) : null;
    const base = {
        country: (text(0) ?? '').toLowerCase(),
        countryName: text(1),
        city: text(2),
    };
    if (obj && typeof obj.time === 'number')
        return { ...base, ok: true, ms: Math.round(obj.time * 1000), error: null };
    if (obj && typeof obj.error === 'string')
        return { ...base, ok: false, ms: null, error: pointError(obj.error) };
    // Массив без времени и без ошибки — точка ответила, но соединиться не смогла.
    if (Array.isArray(items)) return { ...base, ok: false, ms: null, error: 'other' };
    return { ...base, ok: null, ms: null, error: null };
}

/** Зарубежные точки — сначала надёжные европейские: сбой дальней точки превращает блокировку в «нет итога». */
const FOREIGN_FIRST = ['de', 'nl', 'fi', 'se', 'pl', 'fr', 'at', 'ch', 'gb', 'cz', 'it', 'es'];
/** Страны со своей цензурой: их «не соединилась» неотличимо от блокировки — не берём никогда. */
const FOREIGN_NEVER = new Set(['ae', 'by', 'cn', 'ir', 'kz', 'ru', 'tm', 'tr', 'ua', 'uz']);

/**
 * Точки из каталога Check-Host (/nodes/hosts): до трёх в России и до трёх за рубежом — по одной на страну.
 * Только точки самого Check-Host.
 */
export function pickPoints(nodes: Record<string, { location?: unknown }>): {
    foreign: string[];
    ru: string[];
} {
    const entries = Object.entries(nodes).flatMap(([key, node]) => {
        const location = node?.location;
        const country =
            Array.isArray(location) && typeof location[0] === 'string'
                ? location[0].toLowerCase()
                : '';
        return /^[a-z0-9.-]+\.node\.check-host\.net$/.test(key) && country
            ? [{ country, key }]
            : [];
    });
    const rank = (country: string) => {
        const index = FOREIGN_FIRST.indexOf(country);
        return index === -1 ? FOREIGN_FIRST.length : index;
    };
    const seen = new Set<string>();
    const foreign = entries
        .filter((entry) => !FOREIGN_NEVER.has(entry.country))
        .sort((a, b) => rank(a.country) - rank(b.country))
        .filter((entry) => !seen.has(entry.country) && Boolean(seen.add(entry.country)))
        .slice(0, 3);
    return {
        foreign: foreign.map((entry) => entry.key),
        ru: entries
            .filter((entry) => entry.country === 'ru')
            .slice(0, 3)
            .map((entry) => entry.key),
    };
}

/** Сводка по точкам — для строки «Россия x из y · другие a из b». */
export function countPoints(points: IWaveTcpPoint[]) {
    const done = points.filter((row) => row.ok !== null);
    const ru = done.filter((row) => row.country === 'ru');
    const foreign = done.filter((row) => row.country !== 'ru');
    return {
        ruOk: ru.filter((row) => row.ok).length,
        ruTotal: ru.length,
        foreignOk: foreign.filter((row) => row.ok).length,
        foreignTotal: foreign.length,
    };
}

@Injectable()
export class WaveCheckHost {
    private catalog: { at: number; nodes: Record<string, { location: string[] }> } | null = null;
    private readonly inflight = new Map<string, Promise<IWaveTcpReport>>();
    private active = 0;
    private readonly waiters: Array<() => void> = [];

    /** Проверить один порт адреса. Одинаковые цели, запущенные одновременно, — одна проверка. */
    public check(address: string, port: number): Promise<IWaveTcpReport> {
        const target = targetOf(address, port);
        const existing = this.inflight.get(target);
        if (existing) return existing;
        const promise = this.run(target, address, port).finally(() => this.inflight.delete(target));
        this.inflight.set(target, promise);
        return promise;
    }

    private async json(path: string): Promise<Record<string, unknown>> {
        const res = await fetch(`https://check-host.net${path}`, {
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`http_${res.status}`);
        const text = await res.text();
        if (text.length > 1_000_000) throw new Error('too_large');
        return JSON.parse(text) as Record<string, unknown>;
    }

    private async run(target: string, address: string, port: number): Promise<IWaveTcpReport> {
        const report: IWaveTcpReport = {
            verdict: 'unknown',
            port,
            link: null,
            points: [],
            ruOk: 0,
            ruTotal: 0,
            foreignOk: 0,
            foreignTotal: 0,
            error: null,
        };
        if (!checkableAddress(address) || !Number.isInteger(port) || port < 1 || port > 65535) {
            return { ...report, error: 'not_public' };
        }
        if (this.active >= 2) await new Promise<void>((resolve) => this.waiters.push(resolve));
        else this.active++;
        try {
            if (!this.catalog || Date.now() - this.catalog.at > 3_600_000) {
                const data = await this.json('/nodes/hosts');
                this.catalog = {
                    at: Date.now(),
                    nodes: (data.nodes ?? {}) as Record<string, { location: string[] }>,
                };
            }
            const { foreign, ru } = pickPoints(this.catalog.nodes);
            if (ru.length < 2 || foreign.length < 2) throw new Error('not_enough_points');

            const query = new URLSearchParams({ host: target });
            for (const key of [...ru, ...foreign]) query.append('node', key);
            const start = await this.json(`/check-tcp?${query}`);
            // «limit_exceeded» — слишком много проверок подряд: говорим как есть, интерфейс попросит подождать.
            if (typeof start.error === 'string') throw new Error(start.error.slice(0, 40));
            if (
                start.ok !== 1 ||
                typeof start.request_id !== 'string' ||
                !/^[a-zA-Z0-9_-]+$/.test(start.request_id)
            ) {
                throw new Error('not_started');
            }
            report.link = `https://check-host.net/check-report/${start.request_id}`;
            const nodes = (start.nodes ?? {}) as Record<string, unknown>;
            let points: IWaveTcpPoint[] = [];
            for (let attempt = 0; attempt < 12; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 2500));
                const result = await this.json(`/check-result/${start.request_id}`);
                points = Object.entries(nodes).map(([key, meta]) => pointOf(meta, result[key]));
                if (points.length && points.every((point) => point.ok !== null)) break;
            }
            return { ...report, points, verdict: classify(points), ...countPoints(points) };
        } catch (error) {
            return { ...report, error: error instanceof Error ? error.message : 'unavailable' };
        } finally {
            const next = this.waiters.shift();
            if (next) next();
            else this.active--;
        }
    }
}
