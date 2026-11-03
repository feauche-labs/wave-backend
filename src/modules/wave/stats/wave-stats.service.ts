import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { maintenanceActive } from '../monitor/wave-monitor.types';
import {
    bridgeSingleGaps,
    CAPACITY_DAYS,
    CAPACITY_LIMITS,
    datesBetween,
    DAY_MS,
    downtimeWithin,
    estimateCapacity,
    HOUR_MS,
    hourWindow,
    ICapacityEstimate,
    ICapacityPoint,
    localDate,
    localDayStart,
    roundTypical,
} from './wave-stats.logic';

/** Шаг графика онлайна: сутки — 15 минут, неделя — час, 30 дней — 4 часа (около 180 точек). */
const ONLINE_BUCKET_SECONDS: Record<number, number> = { 1: 900, 7: 3600, 30: 14_400 };
/** Онлайн по часам суток — средний за последние четыре недели. */
const HEATMAP_DAYS = 28;
const CACHE_MS = 30_000;

const num = (value: unknown): null | number =>
    value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);

export interface IWaveStatsNow {
    at: string;
    bucketSeconds: number;
    loadPerCore: null | number;
    memory: { total: null | number; used: null | number };
    nodes: {
        connected: number;
        disabled: number;
        failing: number;
        maintenance: number;
        total: number;
    };
    /** Ноды на обслуживании сейчас: до какого времени (null — до отмены). */
    maintenanceNodes: { name: string; until: null | string; uuid: string }[];
    online: { now: null | number; typical: null | { high: number; low: number } };
    series: {
        memPercent: null | number;
        online: null | number;
        rxBps: null | number;
        t: string;
        txBps: null | number;
    }[];
    /** Трафик пользователей с полуночи (пояс панели) и вчера с полуночи до этого же часа. */
    traffic: {
        rxBps: null | number;
        today: null | number;
        txBps: null | number;
        yesterday: null | number;
    };
}

export interface IWaveStats {
    collectedSince: null | string;
    days: number;
    from: string;
    heatmap: {
        cells: (null | number)[][];
        days: number;
        peak: null | { from: number; to: number };
        quiet: null | { from: number; to: number };
    };
    incidents: { count: number; downtimeMs: number };
    nodes: {
        countryCode: string;
        disabled: boolean;
        incidents: number;
        name: string;
        peakOnline: null | number;
        share: null | number;
        traffic: null | number;
        uptime: null | number;
        uuid: string;
    }[];
    online: {
        average: null | number;
        bucketSeconds: number;
        /** Онлайн каждой ноды по тем же корзинам, что и series (только за сутки). */
        byNode: { uuid: string; values: (null | number)[] }[];
        minimum: null | number;
        peak: null | number;
        peakAt: null | string;
        /** Тот же срок раньше (сутки, неделю, 30 дней назад) — по тем же корзинам, что и series. */
        previous: (null | number)[];
        series: { t: string; v: null | number }[];
    };
    paid: { payments: number; rubMinor: number };
    timeZone: string;
    to: string;
    traffic: {
        days: {
            date: string;
            from: string;
            /** Байты по нодам. */
            nodes: Record<string, number>;
            partial: boolean;
            to: string;
            total: number;
        }[];
        /** По часам — только за сутки. */
        hours: { nodes: Record<string, number>; t: string; total: number }[];
        /** Тот же срок раньше. */
        previous: null | number;
        total: null | number;
    };
}

export interface IWaveCapacity {
    calculatedAt: string;
    days: number;
    limits: typeof CAPACITY_LIMITS;
    rows: (ICapacityEstimate & {
        channelMbps: null | number;
        cores: null | number;
        countryCode: string;
        name: string;
        uuid: string;
    })[];
}

/**
 * Wave: статистика главной — «Сейчас» (парк прямо сейчас), «Статистика» (за сутки, неделю, 30 дней) и «Ёмкость»
 * (запас нод). Всё — из поминутных замеров мониторинга (хранятся 30 дней), трафика Ремны по часам, событий и оплат.
 */
@Injectable()
export class WaveStatsService {
    private readonly cache = new Map<string, { at: number; value: unknown }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly settings: WaveMonitorSettingsService,
    ) {}

    private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as T;
        const value = await load();
        this.cache.set(key, { at: Date.now(), value });
        return value;
    }

    // ── Сейчас ──────────────────────────────────────────────────────────────────────

    public now(period: '1h' | '24h'): Promise<IWaveStatsNow> {
        return this.cached(`now:${period}`, () => this.loadNow(period));
    }

    private async loadNow(period: '1h' | '24h'): Promise<IWaveStatsNow> {
        const { hours, bucket } =
            period === '1h' ? { hours: 1, bucket: 60 } : { hours: 24, bucket: 300 };
        // Сутки — по поясу панели: «сегодня» с полуночи, «вчера» — с полуночи до этого же часа.
        const timeZone = (await this.settings.get()).timeZone || 'UTC';
        const started = Date.now();
        const todayStart = localDayStart(localDate(started, timeZone), timeZone);
        const yesterdayStart = localDayStart(
            localDate(todayStart - 12 * HOUR_MS, timeZone),
            timeZone,
        );
        const yesterdayUntil = yesterdayStart + (started - todayStart);
        // Трафик Ремны пишется по часам: от часа, на который пришлось «то же время вчера», берём прошедшую долю.
        const boundaryHour = Math.floor(yesterdayUntil / HOUR_MS) * HOUR_MS;
        const boundaryShare = (yesterdayUntil - boundaryHour) / HOUR_MS;
        const [nodes, failing, maintenance, latest, series, typical, usage] = await Promise.all([
            this.prisma.nodes.findMany({
                select: { uuid: true, name: true, isConnected: true, isDisabled: true },
                orderBy: { viewPosition: 'asc' },
            }),
            this.prisma.waveNodeIncident.findMany({
                where: { status: 'open', kind: 'node_down' },
                select: { nodeUuid: true },
                distinct: ['nodeUuid'],
            }),
            this.settings.maintenance(),
            // Последняя минута замеров — парк прямо сейчас.
            this.prisma.$queryRaw<
                {
                    load: null | number;
                    mem_total: null | number;
                    mem_used: null | number;
                    online: null | number;
                    rx: null | number;
                    tx: null | number;
                }[]
            >(Prisma.sql`
                SELECT sum(online)::float AS online,
                       sum(rx_bps)::float AS rx,
                       sum(tx_bps)::float AS tx,
                       sum(mem_used) FILTER (WHERE up)::float AS mem_used,
                       sum(mem_total) FILTER (WHERE up)::float AS mem_total,
                       avg(load1 / NULLIF(cpus, 0)) FILTER (WHERE up)::float AS load
                FROM wave_node_metrics
                WHERE at = (SELECT max(at) FROM wave_node_metrics)
                  AND at > NOW() - interval '5 minutes'`),
            // Ряд: сумма по парку в каждую минуту, затем среднее в корзине.
            this.prisma.$queryRaw<
                {
                    mem: null | number;
                    online: null | number;
                    rx: null | number;
                    t: Date;
                    tx: null | number;
                }[]
            >(Prisma.sql`
                WITH minutes AS (
                    SELECT at,
                           sum(online)::float AS online,
                           sum(rx_bps)::float AS rx,
                           sum(tx_bps)::float AS tx,
                           avg(mem_used::float / NULLIF(mem_total, 0) * 100) FILTER (WHERE up) AS mem
                    FROM wave_node_metrics
                    WHERE at > NOW() - make_interval(hours => ${hours}::int)
                    GROUP BY at)
                SELECT to_timestamp(floor(extract(epoch FROM at) / ${bucket}::int) * ${bucket}::int) AS t,
                       avg(online)::float AS online, avg(rx)::float AS rx, avg(tx)::float AS tx,
                       avg(mem)::float AS mem
                FROM minutes GROUP BY 1 ORDER BY 1`),
            // «Обычно»: онлайн парка в этот же час за прошлую неделю (без последнего часа), 10–90 перцентиль.
            this.prisma.$queryRaw<{ days: number; high: null | number; low: null | number }[]>(
                Prisma.sql`
                WITH minutes AS (
                    SELECT at, sum(online)::float AS online FROM wave_node_metrics
                    WHERE at > NOW() - interval '7 days' AND at < NOW() - interval '1 hour'
                      AND extract(hour FROM at) = extract(hour FROM NOW() AT TIME ZONE 'UTC')
                    GROUP BY at)
                SELECT percentile_cont(0.1) WITHIN GROUP (ORDER BY online)::float AS low,
                       percentile_cont(0.9) WITHIN GROUP (ORDER BY online)::float AS high,
                       count(DISTINCT at::date)::int AS days
                FROM minutes`,
            ),
            this.prisma.$queryRaw<
                {
                    boundary: null | number;
                    before: null | number;
                    n: number;
                    today: null | number;
                }[]
            >(Prisma.sql`
                SELECT sum(total_bytes) FILTER (WHERE created_at >= ${new Date(todayStart)})::float AS today,
                       sum(total_bytes) FILTER (WHERE created_at < ${new Date(boundaryHour)})::float AS before,
                       sum(total_bytes) FILTER (
                           WHERE created_at >= ${new Date(boundaryHour)}
                             AND created_at < ${new Date(boundaryHour + HOUR_MS)})::float AS boundary,
                       count(*)::int AS n
                FROM nodes_usage_history
                WHERE created_at >= ${new Date(yesterdayStart)}`),
        ]);
        const now = Date.now();
        const now0 = latest[0];
        const typicalRow = typical[0];
        const usageRow = usage[0];
        const hasUsage = !!usageRow && Number(usageRow.n) > 0;
        const round = (value: null | number, digits = 0) =>
            value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
        return {
            at: new Date(now).toISOString(),
            bucketSeconds: bucket,
            nodes: {
                total: nodes.length,
                connected: nodes.filter((node) => node.isConnected && !node.isDisabled).length,
                disabled: nodes.filter((node) => node.isDisabled).length,
                maintenance: nodes.filter((node) =>
                    maintenanceActive(maintenance.get(node.uuid), now),
                ).length,
                failing: failing.length,
            },
            maintenanceNodes: nodes
                .filter((node) => maintenanceActive(maintenance.get(node.uuid), now))
                .map((node) => ({
                    uuid: node.uuid,
                    name: node.name,
                    until: maintenance.get(node.uuid)?.until ?? null,
                })),
            online: {
                now: round(num(now0?.online)),
                typical:
                    typicalRow &&
                    typicalRow.days >= 3 &&
                    typicalRow.low !== null &&
                    typicalRow.high !== null
                        ? {
                              low: roundTypical(typicalRow.low),
                              high: roundTypical(typicalRow.high),
                          }
                        : null,
            },
            traffic: {
                rxBps: round(num(now0?.rx)),
                txBps: round(num(now0?.tx)),
                today: hasUsage ? (num(usageRow.today) ?? 0) : null,
                yesterday: hasUsage
                    ? Math.round(
                          (num(usageRow.before) ?? 0) +
                              (num(usageRow.boundary) ?? 0) * boundaryShare,
                      )
                    : null,
            },
            memory: { used: num(now0?.mem_used), total: num(now0?.mem_total) },
            loadPerCore: round(num(now0?.load), 2),
            series: series.map((row) => ({
                t: row.t.toISOString(),
                online: round(num(row.online)),
                rxBps: round(num(row.rx)),
                txBps: round(num(row.tx)),
                memPercent: round(num(row.mem), 1),
            })),
        };
    }

    // ── Статистика за период ────────────────────────────────────────────────────────

    public async stats(days: 1 | 30 | 7): Promise<IWaveStats> {
        const timeZone = (await this.settings.get()).timeZone || 'UTC';
        return this.cached(`stats:${days}:${timeZone}`, () => this.loadStats(days, timeZone));
    }

    private async loadStats(days: number, timeZone: string): Promise<IWaveStats> {
        const to = Date.now();
        const period = days * DAY_MS;
        const from = to - period;
        // Тот же срок раньше — для сравнения: трафик и пунктир на графике онлайна.
        const previousFrom = from - period;
        const bucket = ONLINE_BUCKET_SECONDS[days] ?? 3600;
        const bucketMs = bucket * 1000;
        const fromDate = new Date(from);
        const toDate = new Date(to);
        const previousFromDate = new Date(previousFrom);
        const heatFrom = new Date(to - HEATMAP_DAYS * DAY_MS);

        const [
            first,
            snapshots,
            heat,
            perNode,
            traffic,
            incidents,
            paid,
            nodes,
            previousTraffic,
            nodeSeries,
        ] = await Promise.all([
            this.prisma.$queryRaw<{ first: Date | null }[]>(
                Prisma.sql`SELECT min(at) AS first FROM wave_node_metrics`,
            ),
            // Один замер — одна минута у всех нод: сумма по ней и есть онлайн парка. С прошлым сроком.
            this.prisma.$queryRaw<{ t: Date; total: number }[]>(Prisma.sql`
                    SELECT at AS t, sum(online)::float AS total FROM wave_node_metrics
                    WHERE at >= ${previousFromDate} AND at < ${toDate}
                    GROUP BY at ORDER BY at`),
            this.prisma.$queryRaw<{ days: number; dow: number; hour: number; v: number }[]>(
                Prisma.sql`
                    WITH snaps AS (
                        SELECT (at AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone} AS local,
                               sum(online)::float AS total
                        FROM wave_node_metrics WHERE at >= ${heatFrom} GROUP BY at)
                    SELECT extract(isodow FROM local)::int AS dow, extract(hour FROM local)::int AS hour,
                           avg(total)::float AS v,
                           (SELECT count(DISTINCT local::date) FROM snaps)::int AS days
                    FROM snaps GROUP BY 1, 2`,
            ),
            this.prisma.$queryRaw<{ peak: null | number; up: null | number; uuid: string }[]>(
                Prisma.sql`
                    SELECT node_uuid::text AS uuid, max(online)::float AS peak,
                           avg(CASE WHEN up THEN 1 ELSE 0 END) FILTER (WHERE NOT maintenance)::float AS up
                    FROM wave_node_metrics WHERE at >= ${fromDate} AND at < ${toDate}
                    GROUP BY node_uuid`,
            ),
            // Трафик пользователей — почасовые итоги Ремны по нодам; по суткам пояса панели раскладываем ниже.
            this.prisma.$queryRaw<{ bytes: number; hour: Date; uuid: string }[]>(Prisma.sql`
                    SELECT date_trunc('hour', created_at) AS hour, node_uuid::text AS uuid,
                           sum(total_bytes)::float AS bytes
                    FROM nodes_usage_history
                    WHERE created_at >= date_trunc('hour', ${fromDate}::timestamp) AND created_at < ${toDate}
                    GROUP BY 1, 2`),
            this.prisma.waveNodeIncident.findMany({
                where: {
                    kind: 'node_down',
                    openedAt: { lt: toDate },
                    OR: [{ resolvedAt: null }, { resolvedAt: { gt: fromDate } }],
                },
                select: { nodeUuid: true, openedAt: true, resolvedAt: true },
            }),
            this.prisma.$queryRaw<{ n: number; rub: number }[]>(Prisma.sql`
                    SELECT coalesce(sum(amount_rub_minor), 0)::float AS rub, count(*)::int AS n
                    FROM wave_billing_payments
                    WHERE counted AND paid_at >= ${fromDate} AND paid_at < ${toDate}`),
            this.prisma.nodes.findMany({
                select: { uuid: true, name: true, countryCode: true, isDisabled: true },
                orderBy: { viewPosition: 'asc' },
            }),
            this.prisma.$queryRaw<{ bytes: null | number; n: number }[]>(Prisma.sql`
                    SELECT sum(total_bytes)::float AS bytes, count(*)::int AS n
                    FROM nodes_usage_history
                    WHERE created_at >= date_trunc('hour', ${previousFromDate}::timestamp)
                      AND created_at < date_trunc('hour', ${fromDate}::timestamp)`),
            // Онлайн каждой ноды по корзинам — только за сутки («Кто сколько людей тянет»).
            days === 1
                ? this.prisma.$queryRaw<{ t: Date; uuid: string; v: null | number }[]>(Prisma.sql`
                          SELECT node_uuid::text AS uuid,
                                 to_timestamp(floor(extract(epoch FROM at) / ${bucket}::int) * ${bucket}::int) AS t,
                                 avg(online)::float AS v
                          FROM wave_node_metrics WHERE at >= ${fromDate} AND at < ${toDate}
                          GROUP BY 1, 2`)
                : Promise.resolve([] as { t: Date; uuid: string; v: null | number }[]),
        ]);

        // Онлайн за период: пик, минимум и среднее — по минутам; график — средний онлайн в корзине.
        // Замеры прошлого срока сдвигаем на срок вперёд — они ложатся в те же корзины, что и нынешние.
        let peak: null | { t: number; v: number } = null;
        let minimum: null | number = null;
        let currentSum = 0;
        let currentCount = 0;
        const buckets = new Map<number, { n: number; sum: number }>();
        const previousBuckets = new Map<number, { n: number; sum: number }>();
        const put = (map: Map<number, { n: number; sum: number }>, t: number, v: number) => {
            const key = Math.floor(t / bucketMs) * bucketMs;
            const cell = map.get(key) ?? { n: 0, sum: 0 };
            cell.sum += v;
            cell.n += 1;
            map.set(key, cell);
        };
        for (const row of snapshots) {
            const t = row.t.getTime();
            const v = Number(row.total);
            if (t < from) {
                put(previousBuckets, t + period, v);
                continue;
            }
            if (!peak || v > peak.v) peak = { t, v };
            minimum = minimum === null ? v : Math.min(minimum, v);
            currentSum += v;
            currentCount += 1;
            put(buckets, t, v);
        }
        const times: number[] = [];
        for (
            let t = Math.floor(from / (bucket * 1000)) * bucket * 1000;
            t <= to;
            t += bucket * 1000
        )
            times.push(t);
        const averaged = (map: Map<number, { n: number; sum: number }>) =>
            bridgeSingleGaps(
                times.map((t) => {
                    const cell = map.get(t);
                    return cell ? cell.sum / cell.n : null;
                }),
            );
        const values = averaged(buckets);
        const previousValues = averaged(previousBuckets);
        // График — с первой корзины, где есть данные: пустое начало — «ещё не собирали», а не провал.
        const startAt = values.findIndex((value) => value !== null);
        const shown = startAt < 0 ? [] : times.slice(startAt);
        const rounded = (value: null | number | undefined) =>
            value === null || value === undefined ? null : Math.round(value);

        const perNodeBuckets = new Map<string, Map<number, number>>();
        for (const row of nodeSeries) {
            const v = num(row.v);
            if (v === null) continue;
            const line = perNodeBuckets.get(row.uuid) ?? new Map<number, number>();
            line.set(row.t.getTime(), v);
            perNodeBuckets.set(row.uuid, line);
        }

        // Онлайн по часам суток.
        const cells: (null | number)[][] = Array.from({ length: 7 }, () =>
            Array<null | number>(24).fill(null),
        );
        let heatDays = 0;
        for (const row of heat) {
            heatDays = Number(row.days) || heatDays;
            const line = cells[Number(row.dow) - 1];
            if (line && row.hour >= 0 && row.hour < 24) line[row.hour] = Math.round(Number(row.v));
        }
        const hourly = Array.from({ length: 24 }, (_, hour) => {
            const vs = cells
                .map((line) => line[hour])
                .filter((v): v is number => v !== null && v !== undefined);
            return vs.length ? vs.reduce((sum, v) => sum + v, 0) / vs.length : null;
        });

        // Сбои — события «нода не на связи».
        const incidentRows = incidents.map((row) => ({
            node: row.nodeUuid,
            openedAt: row.openedAt.getTime(),
            resolvedAt: row.resolvedAt ? row.resolvedAt.getTime() : null,
        }));
        const openedInRange = incidentRows.filter((row) => row.openedAt >= from);

        // Трафик по суткам пояса панели (первые и последние сутки периода — неполные) и по часам — за сутки.
        const byDay = new Map<string, number>();
        const byDayNode = new Map<string, Map<string, number>>();
        const byHourNode = new Map<number, Map<string, number>>();
        const perNodeTraffic = new Map<string, number>();
        const add = (map: Map<string, number>, key: string, bytes: number) =>
            map.set(key, (map.get(key) ?? 0) + bytes);
        for (const row of traffic) {
            const bytes = Number(row.bytes) || 0;
            const hour = row.hour.getTime();
            const day = localDate(hour, timeZone);
            add(byDay, day, bytes);
            add(perNodeTraffic, row.uuid, bytes);
            const dayNodes = byDayNode.get(day) ?? new Map<string, number>();
            add(dayNodes, row.uuid, bytes);
            byDayNode.set(day, dayNodes);
            if (days === 1) {
                const hourNodes = byHourNode.get(hour) ?? new Map<string, number>();
                add(hourNodes, row.uuid, bytes);
                byHourNode.set(hour, hourNodes);
            }
        }
        const hours: IWaveStats['traffic']['hours'] = [];
        if (days === 1)
            for (let t = Math.floor(from / HOUR_MS) * HOUR_MS; t < to; t += HOUR_MS) {
                const hourNodes = byHourNode.get(t) ?? new Map<string, number>();
                hours.push({
                    t: new Date(t).toISOString(),
                    total: [...hourNodes.values()].reduce((sum, bytes) => sum + bytes, 0),
                    nodes: Object.fromEntries(hourNodes),
                });
            }
        const trafficDays = datesBetween(
            localDate(from, timeZone),
            localDate(to - 1, timeZone),
        ).map((date) => {
            const start = localDayStart(date, timeZone);
            const next = start + DAY_MS + 2 * 3_600_000;
            const end = localDayStart(localDate(next, timeZone), timeZone);
            return {
                date,
                total: byDay.get(date) ?? 0,
                nodes: Object.fromEntries(byDayNode.get(date) ?? []),
                from: new Date(Math.max(start, from)).toISOString(),
                to: new Date(Math.min(end, to)).toISOString(),
                partial: start < from || end > to,
            };
        });
        const trafficTotal = traffic.length
            ? trafficDays.reduce((sum, day) => sum + day.total, 0)
            : null;
        const nodeStats = new Map(perNode.map((row) => [row.uuid, row]));

        return {
            days,
            from: fromDate.toISOString(),
            to: toDate.toISOString(),
            timeZone,
            collectedSince: first[0]?.first ? first[0].first.toISOString() : null,
            traffic: {
                total: trafficTotal,
                days: trafficDays,
                hours,
                previous:
                    previousTraffic[0] && Number(previousTraffic[0].n) > 0
                        ? (num(previousTraffic[0].bytes) ?? 0)
                        : null,
            },
            online: {
                peak: peak ? Math.round(peak.v) : null,
                peakAt: peak ? new Date(peak.t).toISOString() : null,
                average: currentCount ? Math.round(currentSum / currentCount) : null,
                minimum: minimum === null ? null : Math.round(minimum),
                bucketSeconds: bucket,
                series: shown.map((t, index) => ({
                    t: new Date(t).toISOString(),
                    v: rounded(values[startAt + index]),
                })),
                previous: previousValues.some((value) => value !== null)
                    ? shown.map((_, index) => rounded(previousValues[startAt + index]))
                    : [],
                byNode: [...perNodeBuckets.entries()].map(([uuid, line]) => ({
                    uuid,
                    values: shown.map((t) => rounded(line.get(t))),
                })),
            },
            heatmap: {
                cells,
                days: heatDays,
                peak: hourWindow(hourly, 'max'),
                quiet: hourWindow(hourly, 'min'),
            },
            incidents: {
                count: openedInRange.length,
                downtimeMs: downtimeWithin(incidentRows, from, to),
            },
            paid: { rubMinor: Number(paid[0]?.rub ?? 0), payments: Number(paid[0]?.n ?? 0) },
            nodes: nodes.map((node) => {
                const row = nodeStats.get(node.uuid);
                const bytes = perNodeTraffic.get(node.uuid) ?? null;
                const up = num(row?.up);
                return {
                    uuid: node.uuid,
                    name: node.name,
                    countryCode: node.countryCode,
                    disabled: node.isDisabled,
                    traffic: bytes,
                    share: bytes !== null && trafficTotal ? (bytes / trafficTotal) * 100 : null,
                    peakOnline: num(row?.peak) === null ? null : Math.round(Number(row?.peak)),
                    uptime: up === null ? null : Math.round(up * 1000) / 10,
                    incidents: openedInRange.filter((item) => item.node === node.uuid).length,
                };
            }),
        };
    }

    // ── Ёмкость ─────────────────────────────────────────────────────────────────────

    public capacity(): Promise<IWaveCapacity> {
        return this.cached('capacity', () => this.loadCapacity());
    }

    private async loadCapacity(): Promise<IWaveCapacity> {
        const since = new Date(Date.now() - CAPACITY_DAYS * DAY_MS);
        const [nodes, overrides, points] = await Promise.all([
            this.prisma.nodes.findMany({
                select: { uuid: true, name: true, countryCode: true, isDisabled: true },
                orderBy: { viewPosition: 'asc' },
            }),
            this.settings.overrides(),
            // Корзины по 15 минут — только на связи и не на обслуживании.
            this.prisma.$queryRaw<
                {
                    cpus: null | number;
                    load: null | number;
                    online: null | number;
                    ram: null | number;
                    rx: null | number;
                    t: Date;
                    tx: null | number;
                    uuid: string;
                }[]
            >(Prisma.sql`
                SELECT node_uuid::text AS uuid,
                       to_timestamp(floor(extract(epoch FROM at) / 900) * 900) AS t,
                       avg(online)::float AS online,
                       avg(mem_used::float / NULLIF(mem_total, 0) * 100)::float AS ram,
                       avg(load1)::float AS load,
                       avg(rx_bps)::float AS rx,
                       avg(tx_bps)::float AS tx,
                       max(cpus)::int AS cpus
                FROM wave_node_metrics
                WHERE at >= ${since} AND up AND NOT maintenance
                GROUP BY 1, 2`),
        ]);
        const byNode = new Map<string, { cores: null | number; points: ICapacityPoint[] }>();
        for (const row of points) {
            const entry = byNode.get(row.uuid) ?? { cores: null, points: [] };
            entry.cores = num(row.cpus) ?? entry.cores;
            entry.points.push({
                t: row.t.getTime(),
                online: num(row.online),
                ram: num(row.ram),
                load: num(row.load),
                rx: num(row.rx),
                tx: num(row.tx),
            });
            byNode.set(row.uuid, entry);
        }
        return {
            calculatedAt: new Date().toISOString(),
            days: CAPACITY_DAYS,
            limits: CAPACITY_LIMITS,
            rows: nodes.map((node) => {
                const entry = byNode.get(node.uuid);
                const channelMbps = overrides.get(node.uuid)?.channelMbps ?? null;
                const cores = entry?.cores ?? null;
                return {
                    uuid: node.uuid,
                    name: node.name,
                    countryCode: node.countryCode,
                    cores,
                    channelMbps,
                    ...estimateCapacity(entry?.points ?? [], {
                        cores,
                        channelMbps,
                        disabled: node.isDisabled,
                    }),
                };
            }),
        };
    }
}
