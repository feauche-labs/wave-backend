import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { IWaveMonitorNode } from './wave-monitor.types';

const KEEP_DAYS = 30;
/** «Обычный» онлайн — за последний час, без последних 5 минут (там может быть само падение). */
const BASELINE_WINDOW_MIN = 60;
const BASELINE_SKIP_MIN = 5;
/** Хотя бы столько замеров за окно — иначе «обычного» ещё не знаем (свежая нода, панель только запущена). */
const BASELINE_MIN_SAMPLES = 20;
const BASELINE_CACHE_MS = 60_000;

const big = (value: null | number) =>
    value === null || !Number.isFinite(value) ? null : BigInt(Math.round(value));

/** Wave: замеры нод раз в минуту — для графиков карточки ноды и «обычного» онлайна. */
@Injectable()
export class WaveNodeMetricsService {
    private baselineCache: { at: number; map: Map<string, number> } | null = null;

    constructor(private readonly prisma: PrismaService) {}

    public async record(nodes: IWaveMonitorNode[], at: Date): Promise<void> {
        const minute = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
        const rows = nodes
            .filter((node) => !node.isDisabled)
            .map((node) => ({
                nodeUuid: node.uuid,
                at: minute,
                up: node.isConnected,
                online: node.isConnected ? (node.online ?? 0) : 0,
                load1: node.isConnected ? node.load1 : null,
                cpus: node.cpus,
                memUsed: node.isConnected ? big(node.memUsed) : null,
                memTotal: big(node.memTotal),
                rxBps: node.isConnected ? big(node.rxBps) : null,
                txBps: node.isConnected ? big(node.txBps) : null,
                maintenance: node.maintenance,
            }));
        if (!rows.length) return;
        await this.prisma.waveNodeMetric.createMany({ data: rows, skipDuplicates: true });
    }

    /** «Обычный» онлайн каждой ноды за последний час — медиана поминутных замеров на связи. */
    public async baselines(): Promise<Map<string, number>> {
        if (this.baselineCache && Date.now() - this.baselineCache.at < BASELINE_CACHE_MS) {
            return this.baselineCache.map;
        }
        const rows = await this.prisma.$queryRaw<{ median: number; node_uuid: string }[]>`
            SELECT node_uuid::text AS node_uuid,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY online)::float AS median
            FROM wave_node_metrics
            WHERE at > NOW() - make_interval(mins => ${BASELINE_WINDOW_MIN}::int)
              AND at < NOW() - make_interval(mins => ${BASELINE_SKIP_MIN}::int)
              AND up AND NOT maintenance
            GROUP BY node_uuid
            HAVING COUNT(*) >= ${BASELINE_MIN_SAMPLES}::int`;
        const map = new Map(rows.map((row) => [row.node_uuid, Number(row.median)]));
        this.baselineCache = { at: Date.now(), map };
        return map;
    }

    /** Ряд для графика: замеры, сложенные в отрезки (1 ч — по минуте, 24 ч — по 5 минут, 7 дней — по часу). */
    public async series(
        nodeUuid: string,
        period: '1h' | '7d' | '24h',
    ): Promise<
        {
            at: string;
            load: null | number;
            memPercent: null | number;
            online: number;
            rxBps: null | number;
            txBps: null | number;
            upPercent: number;
        }[]
    > {
        const { hours, bucket } = {
            '1h': { hours: 1, bucket: 60 },
            '24h': { hours: 24, bucket: 300 },
            '7d': { hours: 168, bucket: 3600 },
        }[period];
        const rows = await this.prisma.$queryRaw<
            {
                at: Date;
                load: null | number;
                mem: null | number;
                online: number;
                rx: null | number;
                tx: null | number;
                up: number;
            }[]
        >(Prisma.sql`
            SELECT to_timestamp(floor(extract(epoch FROM at) / ${bucket}::int) * ${bucket}::int) AS at,
                   avg(load1 / NULLIF(cpus, 0))::float AS load,
                   avg(mem_used::float / NULLIF(mem_total, 0) * 100)::float AS mem,
                   round(avg(online))::int AS online,
                   avg(rx_bps)::float AS rx,
                   avg(tx_bps)::float AS tx,
                   (avg(CASE WHEN up OR maintenance THEN 1 ELSE 0 END) * 100)::float AS up
            FROM wave_node_metrics
            WHERE node_uuid = ${nodeUuid}::uuid AND at > NOW() - make_interval(hours => ${hours}::int)
            GROUP BY 1
            ORDER BY 1`);
        const round = (value: null | number, digits: number) =>
            value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
        return rows.map((row) => ({
            at: row.at.toISOString(),
            load: round(row.load, 2),
            memPercent: round(row.mem, 1),
            online: row.online,
            rxBps: round(row.rx, 0),
            txBps: round(row.tx, 0),
            upPercent: round(row.up, 1) ?? 0,
        }));
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveNodeMetric.deleteMany({
            where: { at: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } },
        });
        // Замеры удалённых нод.
        await this.prisma.$executeRaw`
            DELETE FROM wave_node_metrics m
            WHERE NOT EXISTS (SELECT 1 FROM nodes n WHERE n.uuid = m.node_uuid)`;
    }
}
