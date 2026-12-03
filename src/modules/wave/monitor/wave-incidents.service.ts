import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import {
    IWaveOpenIncident,
    IWaveTimelineStep,
    TWaveIncidentKind,
    TWaveIncidentSeverity,
    TWaveIncidentStatus,
    WAVE_GROUP_KINDS,
} from './wave-monitor.types';

/** Куда ушло сообщение о событии: для ответа «Восстановление», правки волны и напоминаний. */
export interface IWaveIncidentTelegram {
    chatId: string;
    lastReminderAt?: string;
    messageId: number;
    /** Отправлено расширенным оформлением — правится тоже им. */
    rich?: boolean;
    threadId?: number;
}

export interface IWaveIncident {
    details: Record<string, unknown>;
    groupKey: null | string;
    groupName: null | string;
    kind: TWaveIncidentKind;
    nodeName: null | string;
    nodeUuid: null | string;
    openedAt: Date;
    resolvedAt: Date | null;
    /** auto — прошло само; manual:<логин> — закрыто вручную; disabled / deleted / maintenance / node_down / check_disabled. */
    resolvedBy: null | string;
    severity: TWaveIncidentSeverity;
    status: TWaveIncidentStatus;
    telegram: IWaveIncidentTelegram | null;
    timeline: IWaveTimelineStep[];
    uuid: string;
    waveUuid: null | string;
}

export type TWaveIncidentFilter = 'active' | 'all' | 'resolved';

const KEEP_DAYS = 90;

type TRow = Prisma.WaveNodeIncidentGetPayload<object>;

const toIncident = (row: TRow): IWaveIncident => ({
    uuid: row.uuid,
    nodeUuid: row.nodeUuid,
    nodeName: row.nodeName,
    kind: row.kind as TWaveIncidentKind,
    severity: row.severity as TWaveIncidentSeverity,
    status: row.status as TWaveIncidentStatus,
    details: (row.details ?? {}) as Record<string, unknown>,
    timeline: (Array.isArray(row.timeline) ? row.timeline : []) as unknown as IWaveTimelineStep[],
    groupKey: row.groupKey,
    groupName: row.groupName,
    waveUuid: row.waveUuid,
    telegram: (row.telegram ?? null) as IWaveIncidentTelegram | null,
    openedAt: row.openedAt,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
});

const json = (value: unknown) => value as Prisma.InputJsonValue;

/**
 * Wave: события по нодам в базе. Пишет монитор (процесс планировщика), читает и закрывает вручную — API.
 * Шаги хронологии и цифры дописываются одной командой SQL (jsonb), без «прочитал-изменил-записал».
 */
@Injectable()
export class WaveIncidentsService {
    constructor(private readonly prisma: PrismaService) {}

    // ── Для монитора ────────────────────────────────────────────────────────────────────

    public async listOpen(): Promise<IWaveOpenIncident[]> {
        const rows = await this.prisma.waveNodeIncident.findMany({ where: { status: 'open' } });
        return rows.map((row) => ({
            uuid: row.uuid,
            kind: row.kind as TWaveIncidentKind,
            nodeUuid: row.nodeUuid,
            openedAt: row.openedAt,
            severity: row.severity as TWaveIncidentSeverity,
            status: 'open',
            details: (row.details ?? {}) as Record<string, unknown>,
            waveUuid: row.waveUuid,
        }));
    }

    public async create(data: {
        details: Record<string, unknown>;
        groupKey: null | string;
        groupName: null | string;
        kind: TWaveIncidentKind;
        nodeName: null | string;
        nodeUuid: null | string;
        openedAt: Date;
        severity: TWaveIncidentSeverity;
        timeline: IWaveTimelineStep[];
        waveUuid?: null | string;
    }): Promise<IWaveIncident> {
        const row = await this.prisma.waveNodeIncident.create({
            data: {
                ...data,
                details: json(data.details),
                timeline: json(data.timeline),
            },
        });
        return toIncident(row);
    }

    /** Закрыть, если ещё открыто. Вернёт событие или null (уже закрыли — например, вручную). */
    public async resolve(
        uuid: string,
        by: string,
        step: IWaveTimelineStep,
        details?: Record<string, unknown>,
    ): Promise<IWaveIncident | null> {
        const updated = await this.prisma.$executeRaw`
            UPDATE wave_node_incidents
            SET status = 'resolved',
                resolved_at = NOW(),
                resolved_by = ${by},
                timeline = timeline || ${JSON.stringify([step])}::jsonb,
                details = details || ${JSON.stringify(details ?? {})}::jsonb,
                updated_at = NOW()
            WHERE uuid = ${uuid}::uuid AND status = 'open'`;
        return updated ? this.get(uuid) : null;
    }

    /** Событие доступности сменило вид («похоже на блокировку» ↔ «порт не отвечает») или стало серьёзнее. */
    public async setKind(
        uuid: string,
        kind: TWaveIncidentKind,
        severity: TWaveIncidentSeverity,
    ): Promise<void> {
        await this.prisma.waveNodeIncident.updateMany({
            where: { uuid, status: 'open' },
            data: { kind, severity },
        });
    }

    public async appendStep(uuid: string, step: IWaveTimelineStep): Promise<void> {
        await this.prisma.$executeRaw`
            UPDATE wave_node_incidents
            SET timeline = timeline || ${JSON.stringify([step])}::jsonb, updated_at = NOW()
            WHERE uuid = ${uuid}::uuid`;
    }

    public async patchDetails(uuid: string, patch: Record<string, unknown>): Promise<void> {
        await this.prisma.$executeRaw`
            UPDATE wave_node_incidents
            SET details = details || ${JSON.stringify(patch)}::jsonb, updated_at = NOW()
            WHERE uuid = ${uuid}::uuid`;
    }

    public async setTelegram(uuid: string, telegram: IWaveIncidentTelegram | null): Promise<void> {
        await this.prisma.waveNodeIncident.update({
            where: { uuid },
            data: { telegram: telegram ? json(telegram) : Prisma.DbNull },
        });
    }

    public async setWave(uuids: string[], waveUuid: string): Promise<void> {
        if (!uuids.length) return;
        await this.prisma.waveNodeIncident.updateMany({
            where: { uuid: { in: uuids } },
            data: { waveUuid },
        });
    }

    public async get(uuid: string): Promise<IWaveIncident | null> {
        const row = await this.prisma.waveNodeIncident.findUnique({ where: { uuid } });
        return row ? toIncident(row) : null;
    }

    public async members(waveUuid: string): Promise<IWaveIncident[]> {
        const rows = await this.prisma.waveNodeIncident.findMany({
            where: { waveUuid },
            orderBy: { openedAt: 'asc' },
        });
        return rows.map(toIncident);
    }

    public async openWave(groupKey: string): Promise<IWaveIncident | null> {
        const row = await this.prisma.waveNodeIncident.findFirst({
            where: { kind: 'wave', groupKey, status: 'open' },
        });
        return row ? toIncident(row) : null;
    }

    /** Открытые сбои этой группы (не на связи, блокировка, порт не отвечает), ещё не в волне, не раньше since. */
    public async recentDownInGroup(groupKey: string, since: Date): Promise<IWaveIncident[]> {
        const rows = await this.prisma.waveNodeIncident.findMany({
            where: {
                kind: { in: [...WAVE_GROUP_KINDS] },
                groupKey,
                status: 'open',
                waveUuid: null,
                openedAt: { gte: since },
            },
            orderBy: { openedAt: 'asc' },
        });
        return rows.map(toIncident);
    }

    /** Прошлое такое же событие ноды, закрытое недавно, — новое сообщение уйдёт тихим ответом на него. */
    public async recentlyResolved(
        nodeUuid: string,
        kind: TWaveIncidentKind,
        since: Date,
    ): Promise<IWaveIncident | null> {
        const row = await this.prisma.waveNodeIncident.findFirst({
            where: { nodeUuid, kind, status: 'resolved', resolvedAt: { gte: since } },
            orderBy: { resolvedAt: 'desc' },
        });
        return row ? toIncident(row) : null;
    }

    /**
     * Последнее событие каждой ноды и вида за сутки, если оно закрыто вручную, — монитор после перезапуска
     * не откроет их заново, пока проблема не пройдёт.
     */
    public async recentManualCloses(): Promise<{ kind: TWaveIncidentKind; nodeUuid: string }[]> {
        const rows = await this.prisma.$queryRaw<
            { kind: string; node_uuid: string; resolved_by: null | string }[]
        >`
            SELECT DISTINCT ON (node_uuid, kind) node_uuid::text AS node_uuid, kind, resolved_by
            FROM wave_node_incidents
            WHERE node_uuid IS NOT NULL AND kind <> 'wave' AND opened_at > NOW() - INTERVAL '1 day'
            ORDER BY node_uuid, kind, opened_at DESC`;
        return rows
            .filter((row) => row.resolved_by?.startsWith('manual:'))
            .map((row) => ({ nodeUuid: row.node_uuid, kind: row.kind as TWaveIncidentKind }));
    }

    /** Критичные открытые события с сообщением в Telegram — для напоминаний. */
    public async openCritical(): Promise<IWaveIncident[]> {
        const rows = await this.prisma.waveNodeIncident.findMany({
            where: {
                status: 'open',
                severity: 'crit',
                waveUuid: null,
                NOT: { telegram: { equals: Prisma.DbNull } },
            },
        });
        return rows.map(toIncident);
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveNodeIncident.deleteMany({
            where: {
                status: 'resolved',
                resolvedAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) },
            },
        });
    }

    // ── Для страницы «События» ─────────────────────────────────────────────────────────

    /** Верхний уровень ленты: события нод вне волн и сами волны (с нодами внутри). */
    public async list(query: {
        filter: TWaveIncidentFilter;
        nodeUuid?: string;
        q?: string;
        size?: number;
        start?: number;
    }): Promise<{ items: (IWaveIncident & { members?: IWaveIncident[] })[]; total: number }> {
        const where: Prisma.WaveNodeIncidentWhereInput = {
            // Для карточки ноды — все её события, в том числе внутри волн; для ленты — верхний уровень.
            ...(query.nodeUuid ? { nodeUuid: query.nodeUuid } : { waveUuid: null }),
            ...(query.filter === 'active' ? { status: 'open' } : {}),
            ...(query.filter === 'resolved' ? { status: 'resolved' } : {}),
            ...(query.q
                ? {
                      OR: [
                          { nodeName: { contains: query.q, mode: 'insensitive' } },
                          { groupName: { contains: query.q, mode: 'insensitive' } },
                      ],
                  }
                : {}),
        };
        const size = Math.min(Math.max(query.size ?? 25, 5), 200);
        // Сначала активные, потом завершённые; внутри — новые выше.
        const [rows, total] = await Promise.all([
            this.prisma.waveNodeIncident.findMany({
                where,
                orderBy: [{ status: 'asc' }, { openedAt: 'desc' }],
                skip: Math.max(query.start ?? 0, 0),
                take: size,
            }),
            this.prisma.waveNodeIncident.count({ where }),
        ]);
        const page = rows.map(toIncident);

        const waveIds = page.filter((item) => item.kind === 'wave').map((item) => item.uuid);
        const memberRows = waveIds.length
            ? await this.prisma.waveNodeIncident.findMany({
                  where: { waveUuid: { in: waveIds } },
                  orderBy: { openedAt: 'asc' },
              })
            : [];
        const members = new Map<string, IWaveIncident[]>();
        for (const row of memberRows.map(toIncident)) {
            const list = members.get(row.waveUuid as string) ?? [];
            list.push(row);
            members.set(row.waveUuid as string, list);
        }

        return {
            items: page.map((item) =>
                item.kind === 'wave' ? { ...item, members: members.get(item.uuid) ?? [] } : item,
            ),
            total,
        };
    }

    /** Сводка: активные сейчас и итоги за 7 дней (по нодам, волна сама по себе не считается). */
    public async summary(): Promise<{
        active: number;
        autoResolved: number;
        manual: number;
        week: number;
    }> {
        const since = new Date(Date.now() - 7 * 86_400_000);
        const [active, week, autoResolved, manual] = await Promise.all([
            this.prisma.waveNodeIncident.count({ where: { status: 'open', waveUuid: null } }),
            this.prisma.waveNodeIncident.count({
                where: { openedAt: { gte: since }, kind: { not: 'wave' } },
            }),
            this.prisma.waveNodeIncident.count({
                where: { openedAt: { gte: since }, kind: { not: 'wave' }, resolvedBy: 'auto' },
            }),
            this.prisma.waveNodeIncident.count({
                where: {
                    openedAt: { gte: since },
                    kind: { not: 'wave' },
                    resolvedBy: { startsWith: 'manual:' },
                },
            }),
        ]);
        return { active, week, autoResolved, manual };
    }

    /** Похожие события этой ноды за 7 дней — для страницы события. */
    public async similar(incident: IWaveIncident): Promise<IWaveIncident[]> {
        if (!incident.nodeUuid) return [];
        const rows = await this.prisma.waveNodeIncident.findMany({
            where: {
                nodeUuid: incident.nodeUuid,
                uuid: { not: incident.uuid },
                openedAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
            },
            orderBy: { openedAt: 'desc' },
            take: 10,
        });
        return rows.map(toIncident);
    }

    public async remove(uuid: string): Promise<boolean> {
        const incident = await this.get(uuid);
        if (!incident) return false;
        await this.prisma.waveNodeIncident.deleteMany({
            where: { OR: [{ uuid }, ...(incident.kind === 'wave' ? [{ waveUuid: uuid }] : [])] },
        });
        return true;
    }

    public async removeResolved(): Promise<number> {
        const result = await this.prisma.waveNodeIncident.deleteMany({
            where: { status: 'resolved' },
        });
        return result.count;
    }
}
