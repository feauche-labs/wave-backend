import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { IWaveTcpReport, TWaveTcpVerdict, WaveCheckHost } from './wave-check-host';

/**
 * Wave: проверки доступности адресов нод — запуск через Check-Host, история в wave_node_checks (30 дней).
 * Проверяем порт, к которому подключаются люди (из подключений ноды; обычно 443), а не служебный порт ноды: тот
 * обычно открыт только панели и дал бы ложное «не отвечает». Порт не отвечает нигде — заодно смотрим 22: живой ли
 * сервер. Из России открывается не везде — по желанию повторяем через минуту, чтобы не делать вывод по случайности.
 */

export type TWaveCheckSource = 'auto' | 'down' | 'drop' | 'manual' | 'monitor' | 'reserve';

export interface IWaveNodeCheck {
    address: string;
    at: string;
    /** Частичная недоступность подтверждена повторной проверкой. */
    confirmed: boolean;
    error: null | string;
    nodeUuid: string;
    /** Главный порт первым; 22 — только если главный не отвечает нигде. */
    ports: IWaveTcpReport[];
    source: TWaveCheckSource;
    uuid: string;
    verdict: TWaveTcpVerdict;
}

const KEEP_DAYS = 30;
const SSH_PORT = 22;
const CONFIRM_DELAY_MS = 60_000;
/** Проверка без итога (Check-Host не ответил) откладывает следующую плановую только на столько минут. */
const RETRY_AFTER_ERROR_MIN = 10;

type TRow = Prisma.WaveNodeCheckGetPayload<object>;

const toCheck = (row: TRow): IWaveNodeCheck => ({
    uuid: row.uuid,
    nodeUuid: row.nodeUuid,
    address: row.address,
    source: row.source as TWaveCheckSource,
    verdict: row.verdict as TWaveTcpVerdict,
    confirmed: row.confirmed,
    ports: (Array.isArray(row.ports) ? row.ports : []) as unknown as IWaveTcpReport[],
    error: row.error,
    at: row.createdAt.toISOString(),
});

@Injectable()
export class WaveNodeChecksService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly checkHost: WaveCheckHost,
        private readonly settings: WaveMonitorSettingsService,
    ) {}

    /** Порт для проверки: из настроек, иначе порт подключения ноды (сначала Reality, потом 443), иначе 443. */
    public async portFor(nodeUuid: string): Promise<number> {
        const { blockingPort } = await this.settings.get();
        if (blockingPort > 0) return blockingPort;
        const rows = await this.prisma.configProfileInboundsToNodes.findMany({
            where: { nodeUuid },
            select: { configProfileInbounds: { select: { port: true, security: true } } },
        });
        const inbounds = rows
            .map((row) => row.configProfileInbounds)
            .filter((inbound): inbound is { port: number; security: null | string } =>
                Number.isInteger(inbound.port),
            );
        const pick =
            inbounds.find((inbound) => inbound.security === 'reality') ??
            inbounds.find((inbound) => inbound.port === 443) ??
            inbounds[0];
        return pick?.port ?? 443;
    }

    /** Проверить адрес ноды и записать в историю. */
    public async run(
        nodeUuid: string,
        address: string,
        source: TWaveCheckSource,
        options: { confirmPartial?: boolean; port?: number } = {},
    ): Promise<IWaveNodeCheck> {
        const port = options.port ?? (await this.portFor(nodeUuid));
        let main = await this.checkHost.check(address, port);
        let confirmed = false;
        if (options.confirmPartial && main.verdict === 'russia_partial') {
            await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY_MS));
            const again = await this.checkHost.check(address, port);
            if (!again.error) {
                confirmed = again.verdict === 'russia_partial';
                main = again;
            }
        }
        const ports = [main];
        if (main.verdict === 'port_unreachable' && port !== SSH_PORT) {
            ports.push(await this.checkHost.check(address, SSH_PORT));
        }
        const row = await this.prisma.waveNodeCheck.create({
            data: {
                nodeUuid,
                address,
                source,
                verdict: main.verdict,
                confirmed,
                ports: ports as unknown as Prisma.InputJsonValue,
                error: main.error,
            },
        });
        return toCheck(row);
    }

    public async history(nodeUuid: string, limit = 20): Promise<IWaveNodeCheck[]> {
        const rows = await this.prisma.waveNodeCheck.findMany({
            where: { nodeUuid },
            orderBy: { createdAt: 'desc' },
            take: Math.min(100, Math.max(1, limit)),
        });
        return rows.map(toCheck);
    }

    public async get(uuid: string): Promise<IWaveNodeCheck | null> {
        const row = await this.prisma.waveNodeCheck.findUnique({ where: { uuid } });
        return row ? toCheck(row) : null;
    }

    /** Последняя проверка каждого из адресов ноды — и неудавшаяся тоже (чтобы показать, почему нет итога). */
    public async latest(
        nodeUuid: string,
        addresses: string[],
    ): Promise<Map<string, IWaveNodeCheck>> {
        return this.newest(nodeUuid, addresses, {});
    }

    /**
     * Последняя проверка с итогом каждого из адресов: неудачная попытка (Check-Host не ответил или просит
     * подождать) не заслоняет прежний настоящий итог.
     */
    public async latestGood(
        nodeUuid: string,
        addresses: string[],
    ): Promise<Map<string, IWaveNodeCheck>> {
        return this.newest(nodeUuid, addresses, { error: null, verdict: { not: 'unknown' } });
    }

    /**
     * Для планировщика: когда в последний раз проверяли каждый адрес каждой ноды (ключ «нода|адрес», мс).
     * Резервные адреса не в счёт — расписание про рабочий адрес. Попытка без итога считается только первые
     * 10 минут: Check-Host не ответил — повторим скоро, а не через сутки.
     */
    public async lastChecked(): Promise<Map<string, number>> {
        const rows = await this.prisma.$queryRaw<{ address: string; at: Date; node: string }[]>(
            Prisma.sql`
                SELECT node_uuid::text AS node, address, max(created_at) AS at
                FROM wave_node_checks
                WHERE created_at > NOW() - make_interval(days => ${KEEP_DAYS}::int)
                  AND source IN ('monitor', 'manual', 'drop', 'down', 'auto')
                  AND (
                      (error IS NULL AND verdict <> 'unknown')
                      OR created_at > NOW() - make_interval(mins => ${RETRY_AFTER_ERROR_MIN}::int)
                  )
                GROUP BY node_uuid, address`,
        );
        return new Map(rows.map((row) => [`${row.node}|${row.address}`, row.at.getTime()]));
    }

    /** По адресу — своим запросом: частые проверки рабочего адреса не вытесняют редкие проверки резервных. */
    private async newest(
        nodeUuid: string,
        addresses: string[],
        filter: Prisma.WaveNodeCheckWhereInput,
    ): Promise<Map<string, IWaveNodeCheck>> {
        const rows = await Promise.all(
            [...new Set(addresses)].map((address) =>
                this.prisma.waveNodeCheck.findFirst({
                    where: { ...filter, nodeUuid, address },
                    orderBy: { createdAt: 'desc' },
                }),
            ),
        );
        return new Map(
            rows.filter((row): row is TRow => !!row).map((row) => [row.address, toCheck(row)]),
        );
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveNodeCheck.deleteMany({
            where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } },
        });
    }
}
