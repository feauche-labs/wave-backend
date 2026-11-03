import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { RawCacheService } from '@common/raw-cache';
import { CACHE_KEYS } from '@libs/contracts/constants';
import { TNodeSystemInfo, TNodeSystemStats } from '@libs/contracts/models/node-system.schema';

import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { IWaveIncident, WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { WaveMonitorLogic } from './wave-monitor.logic';
import { countryName } from './wave-monitor.messages';
import { IWaveMonitorSettings } from './wave-monitor.settings';
import {
    IWaveMonitorNode,
    IWaveTimelineStep,
    maintenanceActive,
    TWaveMonitorAction,
    WAVE_INCIDENT_SEVERITY,
    WAVE_RESOURCE_KINDS,
} from './wave-monitor.types';
import { WaveNodeMetricsService } from './wave-node-metrics.service';
import { findPaymentHint } from './wave-payment-hint';

const TICK_MS = 10_000;
const METRICS_MS = 60_000;
const CLEANUP_MS = 60 * 60_000;
const REMINDER_CHECK_MS = 60_000;

/**
 * Wave: мониторинг нод. Работает только в процессе планировщика (он один): раз в 10 с смотрит на ноды
 * (таблица nodes + горячий кэш, который пишет проверка нод Ремны), открывает и закрывает события,
 * собирает волну, пишет в Telegram; раз в минуту — замеры для графиков.
 */
@Injectable()
export class WaveMonitorService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveMonitorService.name);
    private readonly logic = new WaveMonitorLogic();
    private readonly timers: NodeJS.Timeout[] = [];
    private running = false;
    /** Ручные закрытия из базы подняты (один раз после запуска процесса). */
    private restored = false;
    private lastSnapshot: { at: Date; nodes: IWaveMonitorNode[] } | null = null;
    private lastReminderCheck = 0;
    /** Напоминание поставлено в очередь, а отметка в базе ещё не записана — не повторяем. */
    private readonly reminded = new Map<string, number>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly rawCache: RawCacheService,
        private readonly incidents: WaveIncidentsService,
        private readonly metrics: WaveNodeMetricsService,
        private readonly settings: WaveMonitorSettingsService,
        private readonly notifier: WaveIncidentNotifierService,
    ) {}

    public onApplicationBootstrap(): void {
        const every = (ms: number, task: () => Promise<void>) => {
            const timer = setInterval(() => void task(), ms);
            timer.unref();
            this.timers.push(timer);
        };
        every(TICK_MS, () => this.tick());
        every(METRICS_MS, () => this.recordMetrics());
        every(CLEANUP_MS, () => this.cleanup());
    }

    public onModuleDestroy(): void {
        for (const timer of this.timers) clearInterval(timer);
    }

    public async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            if (!this.restored) {
                for (const item of await this.incidents.recentManualCloses()) {
                    this.logic.disarm(item.nodeUuid, item.kind);
                }
                this.restored = true;
            }
            const settings = await this.settings.get();
            const nodes = await this.snapshot();
            this.lastSnapshot = { at: new Date(), nodes };
            const [open, overrides, baselines] = await Promise.all([
                this.incidents.listOpen(),
                this.settings.overrides(),
                this.metrics.baselines(),
            ]);

            const actions = this.logic.evaluate({
                nodes,
                open,
                settings,
                now: new Date(),
                overrides,
                baselines,
            });

            const touchedWaves = new Set<string>();
            // Сначала закрытия (иначе волна посчитает уже вернувшуюся ноду), потом открытия.
            for (const action of actions) {
                if (action.type === 'resolve')
                    await this.applyResolve(action, settings, touchedWaves);
            }
            for (const action of actions) {
                if (action.type === 'open') await this.applyOpen(action, settings, touchedWaves);
            }
            const openWaves = open
                .filter((incident) => incident.kind === 'wave')
                .map((incident) => incident.uuid);
            await this.settleWaves(
                new Set([...openWaves, ...touchedWaves]),
                touchedWaves,
                settings,
            );
            await this.reminders(settings);
        } catch (error) {
            this.logger.warn(`Monitor: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.running = false;
        }
    }

    // ── Снимок нод ──────────────────────────────────────────────────────────────────────

    private async snapshot(): Promise<IWaveMonitorNode[]> {
        const rows = await this.prisma.nodes.findMany({
            select: {
                uuid: true,
                name: true,
                address: true,
                port: true,
                countryCode: true,
                providerUuid: true,
                isConnected: true,
                isDisabled: true,
                lastStatusMessage: true,
                provider: { select: { name: true } },
            },
            orderBy: { viewPosition: 'asc' },
        });
        if (!rows.length) return [];
        const maintenance = await this.settings.maintenance();
        const now = Date.now();

        const keys = rows.flatMap((node) => [
            CACHE_KEYS.NODE_SYSTEM_INFO(node.uuid),
            CACHE_KEYS.NODE_SYSTEM_STATS(node.uuid),
            CACHE_KEYS.NODE_USERS_ONLINE(node.uuid),
        ]);
        const values = await this.rawCache.mget<unknown>(keys);

        return rows.map((node, index) => {
            const info = values[index * 3] as null | TNodeSystemInfo;
            const stats = values[index * 3 + 1] as null | TNodeSystemStats;
            const online = values[index * 3 + 2];
            const memTotal =
                info?.memoryTotal ?? (stats ? stats.memoryUsed + stats.memoryFree : null);
            return {
                uuid: node.uuid,
                name: node.name,
                address: node.address,
                port: node.port,
                countryCode: node.countryCode,
                providerUuid: node.providerUuid,
                providerName: node.provider?.name ?? null,
                isConnected: node.isConnected,
                isDisabled: node.isDisabled,
                // Ремна хранит причину строкой JSON — «"timeout…"»; кавычки снимаем.
                lastStatusMessage: node.lastStatusMessage?.replace(/^"(.*)"$/s, '$1') ?? null,
                maintenance: maintenanceActive(maintenance.get(node.uuid), now),
                load1: stats?.loadAvg?.[0] ?? null,
                cpus: info?.cpus ?? null,
                memUsed: stats?.memoryUsed ?? null,
                memTotal,
                rxBps: stats?.interface?.rxBytesPerSec ?? null,
                txBps: stats?.interface?.txBytesPerSec ?? null,
                online: online === null || online === undefined ? null : Number(online),
            };
        });
    }

    // ── Открытие и закрытие ─────────────────────────────────────────────────────────────

    private async applyOpen(
        action: Extract<TWaveMonitorAction, { type: 'open' }>,
        settings: IWaveMonitorSettings,
        touchedWaves: Set<string>,
    ): Promise<void> {
        const { node, kind } = action;
        const group = node.providerUuid
            ? { key: `provider:${node.providerUuid}`, name: node.providerName ?? '—' }
            : node.countryCode && node.countryCode !== 'XX'
              ? { key: `country:${node.countryCode}`, name: countryName(node.countryCode) }
              : null;

        // Нода не отвечает, а оплата её сервера просрочена или подходит к сроку — подскажем проверить оплату.
        const payment =
            kind === 'node_down'
                ? await findPaymentHint(this.prisma, node.uuid).catch(() => null)
                : null;

        const incident = await this.incidents.create({
            kind,
            severity: WAVE_INCIDENT_SEVERITY[kind],
            nodeUuid: node.uuid,
            nodeName: node.name,
            openedAt: action.openedAt,
            timeline: action.timeline,
            groupKey: kind === 'node_down' ? (group?.key ?? null) : null,
            groupName: kind === 'node_down' ? (group?.name ?? null) : null,
            details: {
                ...action.details,
                address: node.port ? `${node.address}:${node.port}` : node.address,
                countryCode: node.countryCode,
                providerName: node.providerName,
                ...(payment ? { payment } : {}),
                ...((WAVE_RESOURCE_KINDS as readonly string[]).includes(kind)
                    ? { minutes: settings.resourceMinutes }
                    : {}),
            },
        });

        if (kind === 'node_down' && settings.waveEnabled && group) {
            if (await this.joinWave(incident, group, settings, touchedWaves)) return;
        }

        const repeatOf =
            settings.repeatQuietMinutes > 0
                ? await this.incidents.recentlyResolved(
                      node.uuid,
                      kind,
                      new Date(Date.now() - settings.repeatQuietMinutes * 60_000),
                  )
                : null;
        this.notifier.opened(incident, settings, repeatOf?.telegram ? repeatOf : null);
    }

    private async applyResolve(
        action: Extract<TWaveMonitorAction, { type: 'resolve' }>,
        settings: IWaveMonitorSettings,
        touchedWaves: Set<string>,
    ): Promise<void> {
        const resolved = await this.incidents.resolve(
            action.incident.uuid,
            action.reason,
            action.step,
            action.details,
        );
        if (!resolved) return;
        if (resolved.waveUuid) {
            touchedWaves.add(resolved.waveUuid);
            await this.incidents.appendStep(resolved.waveUuid, {
                at: action.step.at,
                step: 'wave_node_back',
                tone: 'good',
                data: { node: resolved.nodeName },
            });
        }
        this.notifier.resolved(resolved, settings);
    }

    /**
     * Волна: нода упала, а у её провайдера (или в её стране) уже идёт волна — входит в неё без отдельного
     * сообщения. Иначе, если за окно упало достаточно нод группы, — новая волна из всех них.
     */
    private async joinWave(
        incident: IWaveIncident,
        group: { key: string; name: string },
        settings: IWaveMonitorSettings,
        touchedWaves: Set<string>,
    ): Promise<boolean> {
        const at = new Date().toISOString();
        const joined: IWaveTimelineStep = {
            at,
            step: 'joined_wave',
            tone: 'wave',
            data: { group: group.name },
        };

        const wave = await this.incidents.openWave(group.key);
        if (wave) {
            await this.incidents.setWave([incident.uuid], wave.uuid);
            await this.incidents.appendStep(incident.uuid, joined);
            await this.incidents.appendStep(wave.uuid, {
                at,
                step: 'wave_join',
                tone: 'bad',
                data: { node: incident.nodeName },
            });
            touchedWaves.add(wave.uuid);
            return true;
        }

        const recent = await this.incidents.recentDownInGroup(
            group.key,
            new Date(Date.now() - settings.waveWindowMinutes * 60_000),
        );
        if (recent.length < settings.waveMinNodes) return false;

        const created = await this.incidents.create({
            kind: 'wave',
            severity: 'crit',
            nodeUuid: null,
            nodeName: null,
            groupKey: group.key,
            groupName: group.name,
            openedAt: recent[0].openedAt,
            details: {
                groupType: group.key.startsWith('provider:') ? 'provider' : 'country',
                countryCode: group.key.startsWith('country:') ? group.key.slice(8) : null,
            },
            timeline: [
                {
                    at,
                    step: 'wave_start',
                    tone: 'wave',
                    data: {
                        group: group.name,
                        nodes: recent.length,
                        minutes: settings.waveWindowMinutes,
                    },
                },
            ],
        });
        await this.incidents.setWave(
            recent.map((item) => item.uuid),
            created.uuid,
        );
        for (const item of recent) await this.incidents.appendStep(item.uuid, joined);
        touchedWaves.add(created.uuid);
        return true;
    }

    /** Все ноды волны вернулись — волна закончилась. Изменившиеся волны — правка сообщения. */
    private async settleWaves(
        candidates: Set<string>,
        touched: Set<string>,
        settings: IWaveMonitorSettings,
    ): Promise<void> {
        for (const uuid of candidates) {
            const members = await this.incidents.members(uuid);
            if (!members.length || members.some((member) => member.status === 'open')) continue;
            const ended = await this.incidents.resolve(uuid, 'auto', {
                at: new Date().toISOString(),
                step: 'wave_end',
                tone: 'good',
            });
            if (ended) touched.add(uuid);
        }
        for (const uuid of touched) this.notifier.wave(uuid, settings);
    }

    private async reminders(settings: IWaveMonitorSettings): Promise<void> {
        if (!settings.reminderHours || Date.now() - this.lastReminderCheck < REMINDER_CHECK_MS) {
            return;
        }
        this.lastReminderCheck = Date.now();
        const every = settings.reminderHours * 3_600_000;
        for (const incident of await this.incidents.openCritical()) {
            const last = Math.max(
                incident.telegram?.lastReminderAt
                    ? Date.parse(incident.telegram.lastReminderAt)
                    : incident.openedAt.getTime(),
                this.reminded.get(incident.uuid) ?? 0,
            );
            if (Date.now() - last < every) continue;
            this.reminded.set(incident.uuid, Date.now());
            this.notifier.remind(incident, settings.reminderHours);
        }
    }

    // ── Замеры и уборка ─────────────────────────────────────────────────────────────────

    private async recordMetrics(): Promise<void> {
        const snapshot = this.lastSnapshot;
        if (!snapshot || Date.now() - snapshot.at.getTime() > 2 * TICK_MS) return;
        try {
            await this.metrics.record(snapshot.nodes, snapshot.at);
        } catch (error) {
            this.logger.warn(`Metrics: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private async cleanup(): Promise<void> {
        try {
            await this.metrics.cleanup();
            await this.incidents.cleanup();
            for (const [uuid, at] of this.reminded) {
                if (Date.now() - at > 3 * 86_400_000) this.reminded.delete(uuid);
            }
        } catch (error) {
            this.logger.warn(`Cleanup: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
