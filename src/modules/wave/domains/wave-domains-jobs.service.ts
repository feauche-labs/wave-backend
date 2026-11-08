import { Prisma } from '@prisma/client';

import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveIntegrationsTelegramService } from '../integrations/wave-integrations-telegram.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import {
    certProblem,
    DAY_MS,
    frontSkipped,
    IWaveCertCheck,
    IWaveNoticeState,
    nextNotice,
    parseDomain,
    sameNoticeState,
    TWaveCheckKind,
    TWaveNotice,
} from './wave-domains.logic';
import { certNoticeMessage, zoneNoticeMessage } from './wave-domains.messages';
import { WaveDomainsService } from './wave-domains.service';

const TICK_MS = 5 * 60_000;
const FIRST_TICK_MS = 30_000;
const HOUR_MS = 3_600_000;
/** Обычная проверка сертификата. */
const CHECK_EVERY_MS = 6 * HOUR_MS;
/** После первой беды — повтор через 5 минут (сообщение — только после второй подряд). */
const CONFIRM_AFTER_MS = 5 * 60_000;
/** Пока беда — чаще, чтобы «снова в порядке» пришло скоро. */
const FAILING_EVERY_MS = 30 * 60_000;
const KEEP_EVENTS_DAYS = 180;

type TNotified = Partial<Record<TWaveCheckKind, IWaveNoticeState>>;

const json = (value: unknown) => value as Prisma.InputJsonValue;

/**
 * Wave: фоновая часть «Доменов» — только в процессе планировщика. Раз в 5 минут: сертификаты, которым пора
 * (каждые 6 ч; после беды — через 5 мин; пока беда — раз в 30 мин), сроки регистрации (раз в сутки; ближе 30 дней —
 * каждые 6 ч; сбой справки — через час), сообщения в Telegram, раз в сутки — уборка старой истории.
 */
@Injectable()
export class WaveDomainsJobsService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveDomainsJobsService.name);
    private readonly timers: NodeJS.Timeout[] = [];
    private running = false;
    private cleanedAt = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly domains: WaveDomainsService,
        private readonly telegram: WaveIntegrationsTelegramService,
        private readonly monitorSettings: WaveMonitorSettingsService,
    ) {}

    public onApplicationBootstrap(): void {
        const first = setTimeout(() => void this.tick(), FIRST_TICK_MS);
        first.unref();
        const timer = setInterval(() => void this.tick(), TICK_MS);
        timer.unref();
        this.timers.push(first, timer);
    }

    public onModuleDestroy(): void {
        for (const timer of this.timers) clearTimeout(timer);
    }

    public async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        const step = async (name: string, task: () => Promise<unknown>) => {
            try {
                await task();
            } catch (error) {
                this.logger.warn(
                    `Domains (${name}): ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        };
        try {
            await step('certificates', () => this.checkDue());
            await step('registration', () => this.zonesDue());
            await step('notices', () => this.notices());
            if (Date.now() - this.cleanedAt > DAY_MS) await step('cleanup', () => this.cleanup());
        } finally {
            this.running = false;
        }
    }

    public async checkDue(now = Date.now()): Promise<number> {
        const rows = await this.prisma.waveDomain.findMany();
        const due = rows.filter((row) => {
            if (!row.checkedAt) return true;
            const age = now - row.checkedAt.getTime();
            if (row.failStreak === 1) return age >= CONFIRM_AFTER_MS;
            if (row.failStreak > 1) return age >= FAILING_EVERY_MS;
            return age >= CHECK_EVERY_MS;
        });
        if (due.length) await this.domains.checkRows(due, false);
        return due.length;
    }

    public async zonesDue(now = Date.now()): Promise<number> {
        const used = [
            ...new Set(
                (await this.prisma.waveDomain.findMany({ select: { zone: true } })).map(
                    (row) => row.zone,
                ),
            ),
        ];
        const rows = await this.prisma.waveDomainZone.findMany({ where: { zone: { in: used } } });
        const due = used.filter((zone) => {
            const row = rows.find((item) => item.zone === zone);
            if (!row?.checkedAt) return true;
            const age = now - row.checkedAt.getTime();
            if (row.source === 'error') return age >= HOUR_MS;
            if (row.expiresAt && row.expiresAt.getTime() - now < 30 * DAY_MS)
                return age >= CHECK_EVERY_MS;
            return age >= DAY_MS;
        });
        for (const zone of due) await this.domains.refreshZone(zone);
        return due.length;
    }

    /**
     * Сообщения: по сертификату «видят посетители» и «на сервере» — свой ряд, по сроку домена — свой. Что ушло —
     * в notified; запись «сравнение-и-замена»: домен удалили или поменяли — сообщение не уходит.
     */
    public async notices(now = Date.now()): Promise<number> {
        const timeZone = (await this.monitorSettings.get()).timeZone;
        const on = this.telegram.isOn('wave.domains');
        let sent = 0;
        for (const row of await this.prisma.waveDomain.findMany()) {
            const previous = (row.notified ?? {}) as TNotified;
            const next: TNotified = {};
            const notices: { check: IWaveCertCheck; kind: TWaveCheckKind; notice: TWaveNotice }[] =
                [];
            const front = (row.front ?? null) as IWaveCertCheck | null;
            const server = (row.server ?? null) as IWaveCertCheck | null;
            for (const [kind, check] of [
                ['front', front],
                ['server', server],
            ] as [TWaveCheckKind, IWaveCertCheck | null][]) {
                if (!check || (kind === 'front' && frontSkipped(front, server))) continue;
                const result = nextNotice(
                    {
                        confirmed: row.failStreak >= 2,
                        end: check.cert?.notAfter ?? null,
                        now,
                        problem: certProblem(check, kind, now),
                    },
                    previous[kind] ?? {},
                );
                next[kind] = result.state;
                if (result.notice) notices.push({ kind, check, notice: result.notice });
            }
            const changed =
                Object.keys(previous).length !== Object.keys(next).length ||
                (['front', 'server'] as const).some(
                    (kind) =>
                        !!previous[kind] !== !!next[kind] ||
                        (previous[kind] &&
                            next[kind] &&
                            !sameNoticeState(previous[kind], next[kind])),
                );
            if (!changed) continue;
            const { count } = await this.prisma.waveDomain.updateMany({
                where: { uuid: row.uuid, notified: { equals: json(previous) } },
                data: { notified: json(next) },
            });
            if (count !== 1 || !on) continue;
            for (const item of notices) {
                sent++;
                this.telegram.enqueue(async () => {
                    await this.telegram.send(
                        certNoticeMessage({
                            ...item,
                            name: row.name,
                            port: row.port,
                            timeZone,
                        }),
                        {
                            silent:
                                item.notice.kind === 'recovered' || item.notice.kind === 'renewed',
                        },
                    );
                });
                await this.noted(row.uuid, row.zone, item.kind, item.notice);
            }
        }

        // Сроки доменов. Домен заведён в «Оплатах» — о сроке напоминают они, здесь не дублируем.
        const billed = new Set(
            (
                await this.prisma.waveBillingItem.findMany({
                    where: { archivedAt: null, kind: 'domain', domain: { not: null } },
                    select: { domain: true },
                })
            ).map((item) => {
                const parsed = parseDomain(item.domain ?? '');
                return 'error' in parsed ? '' : parsed.name;
            }),
        );
        const used = new Set(
            (await this.prisma.waveDomain.findMany({ select: { zone: true } })).map(
                (row) => row.zone,
            ),
        );
        for (const zone of await this.prisma.waveDomainZone.findMany({
            where: { zone: { in: [...used] } },
        })) {
            const previous = (zone.notified ?? {}) as IWaveNoticeState;
            const result = nextNotice(
                {
                    confirmed: true,
                    end: zone.expiresAt?.toISOString() ?? null,
                    now,
                    problem: null,
                },
                previous,
            );
            if (sameNoticeState(previous, result.state)) continue;
            const { count } = await this.prisma.waveDomainZone.updateMany({
                where: { zone: zone.zone, notified: { equals: json(previous) } },
                data: { notified: json(result.state) },
            });
            if (count !== 1 || !on || !result.notice || !zone.expiresAt || billed.has(zone.zone))
                continue;
            const notice = result.notice;
            const expiresAt = zone.expiresAt.toISOString();
            sent++;
            this.telegram.enqueue(async () => {
                await this.telegram.send(
                    zoneNoticeMessage({
                        zone: zone.zone,
                        expiresAt,
                        registrar: zone.registrar,
                        notice,
                        timeZone,
                    }),
                    { silent: notice.kind === 'renewed' },
                );
            });
            await this.noted(null, zone.zone, 'zone', notice);
        }
        return sent;
    }

    private async noted(
        domainUuid: null | string,
        zone: string,
        which: 'zone' | TWaveCheckKind,
        notice: TWaveNotice,
    ): Promise<void> {
        await this.prisma.waveDomainEvent.create({
            data: {
                domainUuid,
                zone,
                kind: 'notice',
                data: json({
                    which,
                    notice: notice.kind,
                    ...(notice.kind === 'days' ? { days: notice.days } : {}),
                    ...(notice.kind === 'problem' ? { problem: notice.problem } : {}),
                }),
            },
        });
    }

    private async cleanup(): Promise<void> {
        this.cleanedAt = Date.now();
        const before = new Date(Date.now() - KEEP_EVENTS_DAYS * DAY_MS);
        await this.prisma.waveDomainEvent.deleteMany({ where: { createdAt: { lt: before } } });
        const used = (await this.prisma.waveDomain.findMany({ select: { zone: true } })).map(
            (row) => row.zone,
        );
        await this.prisma.waveDomainZone.deleteMany({ where: { zone: { notIn: used } } });
        await this.prisma.waveDomainEvent.deleteMany({
            where: { domainUuid: null, zone: { notIn: used } },
        });
    }
}
