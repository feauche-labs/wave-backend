import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

export interface IWaveAuditEntry {
    action: string;
    actorName: null | string;
    actorType: 'admin' | 'api' | 'guest';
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
const PAGE = 50;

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
            if (path.startsWith('/api/nodes/')) {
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

    public async list(filter: {
        actor?: string;
        before?: string;
        period?: string;
        q?: string;
    }): Promise<{ actors: string[]; items: unknown[]; nextBefore: null | string }> {
        const days =
            filter.period === '30d'
                ? 30
                : filter.period === '7d'
                  ? 7
                  : filter.period === '90d'
                    ? 90
                    : 1;
        const since = new Date(Date.now() - days * 24 * 60 * 60_000);
        if (filter.period === 'today' || !filter.period) since.setHours(0, 0, 0, 0);

        const q = filter.q?.trim();
        const where = {
            createdAt: { gte: since },
            ...(filter.before ? { id: { lt: BigInt(filter.before) } } : {}),
            ...(filter.actor ? { actorName: filter.actor } : {}),
            ...(q
                ? {
                      OR: [
                          { target: { contains: q, mode: 'insensitive' as const } },
                          { ip: { contains: q } },
                          { actorName: { contains: q, mode: 'insensitive' as const } },
                          { action: { contains: q, mode: 'insensitive' as const } },
                      ],
                  }
                : {}),
        };

        const [rows, actors] = await Promise.all([
            this.prisma.waveAuditLog.findMany({ where, orderBy: { id: 'desc' }, take: PAGE + 1 }),
            this.prisma.waveAuditLog.findMany({
                where: { createdAt: { gte: since }, actorName: { not: null } },
                distinct: ['actorName'],
                select: { actorName: true },
                take: 50,
            }),
        ]);

        const page = rows.slice(0, PAGE);
        return {
            items: page.map((row) => ({ ...row, id: row.id.toString() })),
            nextBefore: rows.length > PAGE ? page[page.length - 1].id.toString() : null,
            actors: actors.map((a) => a.actorName).filter((name): name is string => !!name),
        };
    }

    private async cleanup(): Promise<void> {
        const border = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60_000);
        await this.prisma.waveAuditLog
            .deleteMany({ where: { createdAt: { lt: border } } })
            .catch(() => undefined);
    }
}
