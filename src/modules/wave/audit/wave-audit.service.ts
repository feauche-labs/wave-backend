import { Prisma } from '@prisma/client';

import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { auditSectionOf, WAVE_AUDIT_SECTIONS } from './wave-audit.sections';

export interface IWaveAuditEntry {
    action: string;
    actorName: null | string;
    /** system — сделала сама панель (например, «Переключать само»). */
    actorType: 'admin' | 'api' | 'guest' | 'system';
    actorUuid: null | string;
    durationMs: number;
    ip: null | string;
    method: string;
    path: string;
    status: number;
    target: null | string;
}

const KEEP_DAYS = 90;
const CLEANUP_MS = 6 * 60 * 60_000;

/** Wave: журнал действий — запись (из перехватчика), чтение для страницы, удаление старше 90 дней. */
@Injectable()
export class WaveAuditService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveAuditService.name);
    private readonly tokenNames = new Map<string, { at: number; name: null | string }>();
    private timer: NodeJS.Timeout | null = null;

    constructor(private readonly prisma: PrismaService) {}

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.cleanup(), CLEANUP_MS);
        this.timer.unref();
        void this.cleanup();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    public record(entry: IWaveAuditEntry): void {
        this.prisma.waveAuditLog
            .create({ data: { ...entry, target: entry.target?.slice(0, 300) ?? null } })
            .catch((error: unknown) =>
                this.logger.warn(
                    `Audit write failed: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
    }

    /** Имя токена API по его uuid — кешируем на 10 минут, чтобы не ходить в базу на каждый запрос бота. */
    public async tokenName(uuid: string): Promise<null | string> {
        const cached = this.tokenNames.get(uuid);
        if (cached && Date.now() - cached.at < 600_000) return cached.name;
        const token = await this.prisma.apiTokens
            .findUnique({ where: { uuid }, select: { name: true } })
            .catch(() => null);
        const name = token?.name ?? null;
        this.tokenNames.set(uuid, { at: Date.now(), name });
        return name;
    }

    /**
     * Повтор, а не новое действие: запуск проверки BS Checker, которая уже запускалась, или отправка изменения
     * выходов, которое уже отправлялось («Получить результат» тем же номером). Такие в журнал не пишем.
     */
    public async isRepeat(path: string, uuid: string): Promise<boolean> {
        try {
            if (/^\/api\/wave\/integrations\/bschecker\/runs\/[^/]+\/execute$/.test(path)) {
                const run = await this.prisma.waveBsRun.findUnique({
                    where: { id: uuid },
                    select: { status: true },
                });
                return !!run && run.status !== 'ready';
            }
            if (/^\/api\/wave\/integrations\/bschecker\/changes\/[^/]+\/execute$/.test(path)) {
                const change = await this.prisma.waveBsChange.findUnique({
                    where: { id: uuid },
                    select: { status: true },
                });
                return !!change && change.status !== 'prepared';
            }
        } catch {
            return false;
        }
        return false;
    }

    /** Понятное имя объекта по пути запроса: пользователь, нода, хост — пока он ещё есть в базе. */
    public async resolveTarget(path: string, uuid: string): Promise<null | string> {
        try {
            if (path.startsWith('/api/users/')) {
                // Пользователь в API — числовой id (в маршрутах :userId).
                if (!/^\d+$/.test(uuid)) return null;
                return (
                    (
                        await this.prisma.users.findUnique({
                            where: { id: BigInt(uuid) },
                            select: { username: true },
                        })
                    )?.username ?? null
                );
            }
            // BS Checker: запуск — цель и нода, изменение выходов — имя точки (вместо номера).
            if (path.startsWith('/api/wave/integrations/bschecker/runs/')) {
                const run = await this.prisma.waveBsRun.findUnique({
                    where: { id: uuid },
                    select: { target: true, nodeName: true },
                });
                return run ? [run.target, run.nodeName].filter(Boolean).join(' · ') : null;
            }
            if (path.startsWith('/api/wave/integrations/bschecker/changes/')) {
                return (
                    (
                        await this.prisma.waveBsChange.findUnique({
                            where: { id: uuid },
                            select: { pointName: true },
                        })
                    )?.pointName ?? null
                );
            }
            if (path.startsWith('/api/wave/incidents/')) {
                const incident = await this.prisma.waveNodeIncident.findUnique({
                    where: { uuid },
                    select: { nodeName: true, groupName: true },
                });
                return incident?.nodeName ?? incident?.groupName ?? null;
            }
            if (path.startsWith('/api/wave/billing/items/')) {
                return (
                    (
                        await this.prisma.waveBillingItem.findUnique({
                            where: { id: uuid },
                            select: { title: true },
                        })
                    )?.title ?? null
                );
            }
            if (path.startsWith('/api/wave/billing/payments/')) {
                return (
                    (
                        await this.prisma.waveBillingPayment.findUnique({
                            where: { id: uuid },
                            select: { item: { select: { title: true } } },
                        })
                    )?.item.title ?? null
                );
            }
            if (path.startsWith('/api/wave/billing/providers/')) {
                return (
                    (
                        await this.prisma.infraProviders.findUnique({
                            where: { uuid },
                            select: { name: true },
                        })
                    )?.name ?? null
                );
            }
            if (path.startsWith('/api/wave/integrations/domains/')) {
                const domain = await this.prisma.waveDomain.findUnique({
                    where: { uuid },
                    select: { name: true, port: true },
                });
                return domain
                    ? domain.port === 443
                        ? domain.name
                        : `${domain.name}:${domain.port}`
                    : null;
            }
            if (path.startsWith('/api/wave/scenarios/runs/')) {
                return (
                    (
                        await this.prisma.waveScenarioRun.findUnique({
                            where: { uuid },
                            select: { nodeName: true },
                        })
                    )?.nodeName ?? null
                );
            }
            if (
                path.startsWith('/api/nodes/') ||
                path.startsWith('/api/wave/nodes/') ||
                path.startsWith('/api/wave/scenarios/nodes/')
            ) {
                return (
                    (
                        await this.prisma.nodes.findUnique({
                            where: { uuid },
                            select: { name: true },
                        })
                    )?.name ?? null
                );
            }
            if (path.startsWith('/api/hosts/')) {
                return (
                    (
                        await this.prisma.hosts.findUnique({
                            where: { uuid },
                            select: { remark: true },
                        })
                    )?.remark ?? null
                );
            }
        } catch {
            return null;
        }
        return null;
    }

    /**
     * Страница «Логов»: записи за период по страницам (start, size), всего записей, кто и какие действия были
     * за период (для выпадающих фильтров). Фильтры — по разделу, кто, действию, объекту, IP и результату.
     */
    public async table(filter: {
        action?: string;
        actor?: string;
        ip?: string;
        period?: string;
        result?: string;
        section?: string;
        size?: number;
        start?: number;
        target?: string;
    }): Promise<{
        actions: string[];
        actors: string[];
        items: unknown[];
        total: number;
    }> {
        const days = { '7d': 7, '30d': 30, '90d': 90 }[filter.period ?? ''] ?? 1;
        const since = new Date(Date.now() - days * 24 * 60 * 60_000);
        if (!filter.period || filter.period === 'today') since.setHours(0, 0, 0, 0);

        const section = WAVE_AUDIT_SECTIONS.find((item) => item.key === filter.section);
        const knownPrefixes = WAVE_AUDIT_SECTIONS.flatMap((item) => item.prefixes);
        const sectionWhere: Prisma.WaveAuditLogWhereInput | undefined = section
            ? { OR: section.prefixes.map((prefix) => ({ path: { startsWith: prefix } })) }
            : filter.section === 'other'
              ? { AND: knownPrefixes.map((prefix) => ({ NOT: { path: { startsWith: prefix } } })) }
              : undefined;

        const where: Prisma.WaveAuditLogWhereInput = {
            createdAt: { gte: since },
            ...(filter.actor ? { actorName: filter.actor } : {}),
            ...(filter.action ? { action: filter.action } : {}),
            ...(filter.target
                ? { target: { contains: filter.target.trim(), mode: 'insensitive' } }
                : {}),
            ...(filter.ip ? { ip: { contains: filter.ip.trim() } } : {}),
            ...(filter.result === 'ok' ? { status: { lt: 400 } } : {}),
            ...(filter.result === 'error' ? { status: { gte: 400 } } : {}),
            ...(sectionWhere ? { AND: [sectionWhere] } : {}),
        };

        const size = Math.min(Math.max(filter.size ?? 25, 5), 200);
        const start = Math.max(filter.start ?? 0, 0);
        const inPeriod = { createdAt: { gte: since } };
        const [rows, total, actors, actions] = await Promise.all([
            this.prisma.waveAuditLog.findMany({
                where,
                orderBy: { id: 'desc' },
                skip: start,
                take: size,
            }),
            this.prisma.waveAuditLog.count({ where }),
            this.prisma.waveAuditLog.findMany({
                where: { ...inPeriod, actorName: { not: null } },
                distinct: ['actorName'],
                select: { actorName: true },
                take: 100,
            }),
            this.prisma.waveAuditLog.findMany({
                where: inPeriod,
                distinct: ['action'],
                select: { action: true },
                take: 300,
            }),
        ]);

        return {
            items: rows.map((row) => ({
                ...row,
                id: row.id.toString(),
                section: auditSectionOf(row.path),
            })),
            total,
            actors: actors.map((a) => a.actorName).filter((name): name is string => !!name),
            actions: actions.map((a) => a.action),
        };
    }

    private async cleanup(): Promise<void> {
        const border = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60_000);
        await this.prisma.waveAuditLog
            .deleteMany({ where: { createdAt: { lt: border } } })
            .catch(() => undefined);
    }
}
