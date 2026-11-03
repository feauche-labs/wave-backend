import { isIP } from 'node:net';

import { Injectable } from '@nestjs/common';

/**
 * Wave: проверка TCP-порта через Check-Host (как в nodeservice) — отвечает ли адрес из России и из других стран.
 * Ключ не нужен. Не больше двух проверок одновременно, одна и та же цель — одна проверка.
 */

export type TWaveTcpVerdict =
    | 'port_unreachable'
    | 'reachable'
    | 'russia_partial'
    | 'russia_unreachable'
    | 'unknown';

interface IObservation {
    country: string;
    state: 'failed' | 'ok' | 'pending';
}

export interface IWaveTcpReport {
    error: null | string;
    foreignOk: number;
    foreignTotal: number;
    link: null | string;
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

/** Решают ответившие точки, если их хватает: две в России и две в других странах. */
function classify(all: IObservation[]): TWaveTcpVerdict {
    const rows = all.filter((row) => row.state !== 'pending');
    const ru = rows.filter((row) => row.country === 'ru');
    const foreign = rows.filter((row) => row.country !== 'ru');
    if (ru.length < 2 || new Set(foreign.map((row) => row.country)).size < 2) return 'unknown';
    if (ru.every((row) => row.state === 'failed') && foreign.every((row) => row.state === 'ok'))
        return 'russia_unreachable';
    if (rows.every((row) => row.state === 'failed')) return 'port_unreachable';
    if (ru.every((row) => row.state === 'ok') && foreign.some((row) => row.state === 'ok'))
        return 'reachable';
    if (foreign.every((row) => row.state === 'ok') && ru.some((row) => row.state === 'ok'))
        return 'russia_partial';
    return 'unknown';
}

/** Итог по нескольким портам: хоть один отвечает — адрес рабочий. */
export function combineReports(reports: IWaveTcpReport[]): IWaveTcpReport {
    const pick = (verdict: TWaveTcpVerdict) => reports.find((report) => report.verdict === verdict);
    return (
        pick('reachable') ??
        pick('russia_partial') ??
        pick('russia_unreachable') ??
        pick('unknown') ??
        reports[0]
    );
}

@Injectable()
export class WaveCheckHost {
    private catalog: { at: number; nodes: Record<string, { location: string[] }> } | null = null;
    private readonly inflight = new Map<string, Promise<IWaveTcpReport>>();
    private active = 0;
    private readonly waiters: Array<() => void> = [];

    public check(ip: string, port: number): Promise<IWaveTcpReport> {
        const target = `${isIP(ip) === 6 ? `[${ip}]` : ip}:${port}`;
        const existing = this.inflight.get(target);
        if (existing) return existing;
        const promise = this.run(target, ip, port).finally(() => this.inflight.delete(target));
        this.inflight.set(target, promise);
        return promise;
    }

    /** Адрес сервера: сначала порт ноды, не отвечает — 443 и 22 (сервер мог закрыть порт ноды снаружи). */
    public async checkServer(ip: string, nodePort: null | number): Promise<IWaveTcpReport> {
        const ports = [...new Set([nodePort ?? 2222, 443, 22])];
        const reports: IWaveTcpReport[] = [];
        for (const port of ports) {
            const report = await this.check(ip, port);
            reports.push(report);
            // Ответил — дальше не нужно; Check-Host не проверил (лимит, сбой) — другие порты тоже не проверит.
            if (report.verdict === 'reachable' || report.error) break;
        }
        return combineReports(reports);
    }

    private async json(path: string): Promise<Record<string, unknown>> {
        const res = await fetch(`https://check-host.net${path}`, {
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`Check-Host: HTTP ${res.status}`);
        const text = await res.text();
        if (text.length > 1_000_000) throw new Error('Check-Host: response too large');
        return JSON.parse(text) as Record<string, unknown>;
    }

    private async run(target: string, ip: string, port: number): Promise<IWaveTcpReport> {
        const report: IWaveTcpReport = {
            verdict: 'unknown',
            port,
            link: null,
            ruOk: 0,
            ruTotal: 0,
            foreignOk: 0,
            foreignTotal: 0,
            error: null,
        };
        if (!publicIp(ip) || !Number.isInteger(port) || port < 1 || port > 65535) {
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
            const entries = Object.entries(this.catalog.nodes).filter(
                ([key, node]) =>
                    /^[a-z0-9.-]+\.node\.check-host\.net$/.test(key) &&
                    Array.isArray(node.location),
            );
            const ru = entries.filter(([, node]) => node.location[0] === 'ru').slice(0, 3);
            const seen = new Set<string>();
            const foreign = entries
                .filter(([, node]) => {
                    const country = node.location[0] ?? '';
                    if (country === 'ru' || seen.has(country)) return false;
                    seen.add(country);
                    return true;
                })
                .slice(0, 3);
            if (ru.length < 2 || foreign.length < 2) throw new Error('not_enough_points');

            const query = new URLSearchParams({ host: target });
            for (const [key] of [...ru, ...foreign]) query.append('node', key);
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
            const nodes = (start.nodes ?? {}) as Record<string, string[]>;
            let observations: IObservation[] = [];
            for (let attempt = 0; attempt < 12; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 2500));
                const result = await this.json(`/check-result/${start.request_id}`);
                // null — точка ещё проверяет; массив без времени — точка ответила, что соединиться не смогла.
                let waiting = false;
                observations = Object.entries(nodes).map(([key, meta]) => {
                    const items = result[key];
                    const leg = Array.isArray(items) ? (items[0] as unknown) : null;
                    const obj =
                        leg && typeof leg === 'object' ? (leg as Record<string, unknown>) : null;
                    if (!Array.isArray(items)) waiting = true;
                    return {
                        country: meta[0] ?? '',
                        state:
                            obj && typeof obj.time === 'number'
                                ? 'ok'
                                : obj && typeof obj.error === 'string'
                                  ? 'failed'
                                  : 'pending',
                    };
                });
                if (observations.length && !waiting) break;
            }
            const done = observations.filter((row) => row.state !== 'pending');
            const ruRows = done.filter((row) => row.country === 'ru');
            const foreignRows = done.filter((row) => row.country !== 'ru');
            return {
                ...report,
                verdict: classify(observations),
                ruOk: ruRows.filter((row) => row.state === 'ok').length,
                ruTotal: ruRows.length,
                foreignOk: foreignRows.filter((row) => row.state === 'ok').length,
                foreignTotal: foreignRows.length,
            };
        } catch (error) {
            return { ...report, error: error instanceof Error ? error.message : 'unavailable' };
        } finally {
            const next = this.waiters.shift();
            if (next) next();
            else this.active--;
        }
    }
}
