import { isIP } from 'node:net';

import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { TNodeIps } from '@libs/contracts/models/node-ips.schema';

import { checkableAddress } from '../nodes/wave-check-host';
import {
    IWaveNodeCheck,
    TWaveCheckSource,
    WaveNodeChecksService,
} from '../nodes/wave-node-checks.service';
import { WaveScenarioSettingsService } from '../scenarios/wave-scenario-settings.service';
import { blockedFromRussia, briefOf, reachDecision, stepData } from './wave-blocking.logic';
import { WaveIncidentsService } from './wave-incidents.service';
import { IWaveMonitorSettings } from './wave-monitor.settings';
import {
    IWaveMonitorNode,
    IWaveOpenIncident,
    IWaveTimelineStep,
    TWaveIncidentSeverity,
    TWaveReachKind,
    WAVE_REACH_KINDS,
} from './wave-monitor.types';

export { briefOf, stepData };

/**
 * Wave: доступность адресов нод снаружи (Check-Host) — плановые проверки, проверка при падении онлайна и когда нода
 * не на связи. Решает, открыть ли «Похоже на блокировку» (из России не открывается, из других стран открывается)
 * или «Порт не отвечает» (не открывается нигде), и закрывает их, когда порт снова открыт и онлайн вернулся.
 * Сами события открывает и закрывает монитор (волна, Telegram) — через обработчики attach().
 */

const SCHEDULE_MS = 60_000;
/** Плановых проверок в минуту — Check-Host бесплатный, не злоупотребляем. */
const PER_MINUTE = 2;
/** Пока по ноде открыто событие о доступности — проверяем её так часто. */
const OPEN_RECHECK_MS = 5 * 60_000;
/** Свежая проверка (моложе) годится при падении онлайна — новую не запускаем. */
const REUSE_MS = 5 * 60_000;
/** Закрыли вручную — столько не открываем заново тот же вид события. */
const MANUAL_QUIET_MS = 6 * 3_600_000;

const isReach = (kind: string): kind is TWaveReachKind =>
    (WAVE_REACH_KINDS as readonly string[]).includes(kind);

export interface IWaveBlockingHandlers {
    open(input: {
        details: Record<string, unknown>;
        kind: TWaveReachKind;
        node: IWaveMonitorNode;
        severity: TWaveIncidentSeverity;
        timeline: IWaveTimelineStep[];
    }): Promise<void>;
    resolve(
        incident: IWaveOpenIncident,
        reason: 'auto' | 'check_disabled',
        step: IWaveTimelineStep,
        details?: Record<string, unknown>,
    ): Promise<void>;
}

@Injectable()
export class WaveBlockingService {
    private readonly logger = new Logger(WaveBlockingService.name);
    private handlers: IWaveBlockingHandlers | null = null;
    /** Ноды, которые сейчас проверяются, — второй проверки не запускаем. */
    private readonly busy = new Set<string>();
    /** Последний известный адрес ноды — заметить смену адреса. */
    private readonly addresses = new Map<string, string>();
    /** Проверить при первой возможности (адрес сменили при открытом событии). */
    private readonly dueNow = new Set<string>();
    private lastSchedule = 0;
    private scheduling = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly checks: WaveNodeChecksService,
        private readonly incidents: WaveIncidentsService,
        private readonly scenarios: WaveScenarioSettingsService,
    ) {}

    public attach(handlers: IWaveBlockingHandlers): void {
        this.handlers = handlers;
    }

    /** Каждый шаг монитора: адрес ноды сменили при открытом событии — строка в событии и проверка сразу. */
    public async observe(nodes: IWaveMonitorNode[], open: IWaveOpenIncident[]): Promise<void> {
        const at = new Date().toISOString();
        const alive = new Set<string>();
        for (const node of nodes) {
            alive.add(node.uuid);
            const prev = this.addresses.get(node.uuid);
            this.addresses.set(node.uuid, node.address);
            if (!prev || prev === node.address) continue;
            const related = open.filter(
                (incident) =>
                    incident.nodeUuid === node.uuid &&
                    (isReach(incident.kind) || incident.kind === 'node_down'),
            );
            for (const incident of related) {
                await this.incidents.appendStep(incident.uuid, {
                    at,
                    step: 'address_changed',
                    tone: 'info',
                    data: { from: prev, to: node.address },
                });
                if (isReach(incident.kind)) {
                    await this.incidents.patchDetails(incident.uuid, {
                        addressFrom: (incident.details.addressFrom as string | undefined) ?? prev,
                        addressTo: node.address,
                    });
                }
            }
            if (related.length) this.dueNow.add(node.uuid);
        }
        for (const uuid of this.addresses.keys()) if (!alive.has(uuid)) this.addresses.delete(uuid);
    }

    /** Раз в минуту: плановые проверки — по две ноды, сначала срочные и с открытым событием. */
    public async schedule(
        nodes: IWaveMonitorNode[],
        settings: IWaveMonitorSettings,
        baselines: Map<string, number>,
    ): Promise<void> {
        if (this.scheduling || Date.now() - this.lastSchedule < SCHEDULE_MS) return;
        this.lastSchedule = Date.now();
        this.scheduling = true;
        try {
            const open = await this.incidents.listOpen();
            const reachOpen = new Map<string, IWaveOpenIncident>();
            const downOpen = new Set<string>();
            for (const incident of open) {
                if (!incident.nodeUuid) continue;
                if (isReach(incident.kind)) reachOpen.set(incident.nodeUuid, incident);
                if (incident.kind === 'node_down') downOpen.add(incident.nodeUuid);
            }
            if (!settings.enabled || !settings.blockingEnabled) {
                for (const incident of reachOpen.values()) {
                    await this.handlers?.resolve(incident, 'check_disabled', {
                        at: new Date().toISOString(),
                        step: 'closed_check_disabled',
                        tone: 'info',
                    });
                }
                return;
            }
            const last = await this.checks.lastChecked();
            const now = Date.now();
            const period = settings.blockingPeriodHours * 3_600_000;
            const due = nodes
                .filter(
                    (node) =>
                        !node.isDisabled &&
                        !node.maintenance &&
                        !this.busy.has(node.uuid) &&
                        !downOpen.has(node.uuid) &&
                        checkableAddress(node.address),
                )
                .map((node) => {
                    const lastAt = last.get(`${node.uuid}|${node.address}`) ?? 0;
                    const urgent = this.dueNow.has(node.uuid);
                    const hasOpen = reachOpen.has(node.uuid);
                    const isDue = urgent || now - lastAt >= (hasOpen ? OPEN_RECHECK_MS : period);
                    return { node, lastAt, urgent, hasOpen, isDue };
                })
                .filter((item) => item.isDue)
                .sort(
                    (a, b) =>
                        Number(b.urgent) - Number(a.urgent) ||
                        Number(b.hasOpen) - Number(a.hasOpen) ||
                        a.lastAt - b.lastAt,
                )
                .slice(0, PER_MINUTE);
            for (const item of due) {
                this.dueNow.delete(item.node.uuid);
                void this.checkAndApply(item.node, 'monitor', settings, baselines);
            }
        } catch (error) {
            this.logger.warn(`Blocking schedule: ${String(error)}`);
        } finally {
            this.scheduling = false;
        }
    }

    /**
     * Онлайн упал: проверить снаружи (проверка моложе 5 минут годится) и сказать, какое событие открыть —
     * «Похоже на блокировку», «Порт не отвечает» или обычное «Онлайн упал».
     */
    public async verifyDrop(
        node: IWaveMonitorNode,
        settings: IWaveMonitorSettings,
    ): Promise<{ check: IWaveNodeCheck | null; kind: 'online_drop' | TWaveReachKind }> {
        if (!settings.blockingOnDrop || !checkableAddress(node.address))
            return { kind: 'online_drop', check: null };
        const recent = (await this.checks.latestGood(node.uuid, [node.address])).get(node.address);
        const fresh = recent && Date.now() - Date.parse(recent.at) <= REUSE_MS ? recent : null;
        const check =
            fresh ??
            (await this.checks.run(node.uuid, node.address, 'drop', {
                confirmPartial: settings.blockingConfirmPartial,
            }));
        const kind = blockedFromRussia(check)
            ? 'node_blocked'
            : check.verdict === 'port_unreachable'
              ? 'server_down'
              : 'online_drop';
        return { kind, check };
    }

    /** Нода не на связи с панелью: одна проверка снаружи — в событие, без вывода «блокировка». */
    public async diagnoseDown(node: IWaveMonitorNode, incidentUuid: string): Promise<void> {
        if (!checkableAddress(node.address) || this.busy.has(node.uuid)) return;
        this.busy.add(node.uuid);
        try {
            const check = await this.checks.run(node.uuid, node.address, 'down');
            if (check.error) return;
            const brief = briefOf(check);
            await this.incidents.patchDetails(incidentUuid, { outside: brief });
            await this.incidents.appendStep(incidentUuid, {
                at: new Date().toISOString(),
                step: 'outside_check',
                tone: 'info',
                data: stepData(brief),
            });
        } finally {
            this.busy.delete(node.uuid);
        }
    }

    /**
     * Сколько резервных IP у ноды, переключит ли её сценарий («Похоже на блокировку → Резервный IP») и не домен ли
     * адрес (домен меняют в DNS) — для подсказки в событии.
     */
    public async reserveInfo(
        nodeUuid: string,
    ): Promise<{ auto: boolean; count: number; domain: boolean }> {
        const [node, scenario] = await Promise.all([
            this.prisma.nodes.findUnique({
                where: { uuid: nodeUuid },
                select: { ips: true, address: true },
            }),
            this.scenarios.reserveAuto(nodeUuid).catch(() => ({ on: false })),
        ]);
        const ips = (node?.ips ?? []) as TNodeIps;
        const count = ips.filter((item) => item.status === 'RESERVE').length;
        const domain = !!node && isIP(node.address) === 0;
        return { count, auto: scenario.on && count > 0 && !domain, domain };
    }

    private async checkAndApply(
        node: IWaveMonitorNode,
        source: TWaveCheckSource,
        settings: IWaveMonitorSettings,
        baselines: Map<string, number>,
    ): Promise<void> {
        if (this.busy.has(node.uuid)) return;
        this.busy.add(node.uuid);
        try {
            const check = await this.checks.run(node.uuid, node.address, source, {
                confirmPartial: settings.blockingConfirmPartial,
            });
            await this.apply(node, check, baselines);
        } catch (error) {
            this.logger.warn(`Blocking check ${node.name}: ${String(error)}`);
        } finally {
            this.busy.delete(node.uuid);
        }
    }

    /** Итог проверки → открыть, обновить или закрыть «Похоже на блокировку» / «Порт не отвечает». */
    private async apply(
        node: IWaveMonitorNode,
        check: IWaveNodeCheck,
        baselines: Map<string, number>,
    ): Promise<void> {
        if (!this.handlers) return;
        // Пока шла проверка, адрес ноды сменили — итог про старый адрес, он уже не важен.
        const current = this.addresses.get(node.uuid);
        if (current && current !== check.address) return;

        const open = (await this.incidents.listOpen()).filter(
            (incident) => incident.nodeUuid === node.uuid,
        );
        const reach = open.find((incident) => isReach(incident.kind)) ?? null;
        const baseline = reach ? Number(reach.details.baseline) : NaN;
        const decision = reachDecision({
            check,
            open: reach ? (reach.kind as TWaveReachKind) : null,
            openSeverity: reach?.severity ?? null,
            hasDown: open.some((incident) => incident.kind === 'node_down'),
            baseline: Number.isFinite(baseline) ? baseline : null,
            usual: baselines.get(node.uuid) ?? null,
            online: node.online,
        });
        const brief = briefOf(check);
        const at = new Date().toISOString();

        switch (decision.type) {
            case 'open': {
                if (await this.closedByHandRecently(node.uuid, decision.kind)) return;
                await this.handlers.open({
                    node,
                    kind: decision.kind,
                    severity: decision.severity,
                    details: { check: brief, reserve: await this.reserveInfo(node.uuid) },
                    timeline: [{ at, step: 'outside_check', tone: 'bad', data: stepData(brief) }],
                });
                return;
            }
            case 'update':
                if (!reach) return;
                await this.incidents.patchDetails(reach.uuid, {
                    check: brief,
                    // Стало «похоже на блокировку» — подсказка про резервные IP нужна и здесь.
                    ...(decision.changed && decision.kind === 'node_blocked'
                        ? { reserve: await this.reserveInfo(node.uuid) }
                        : {}),
                });
                if (decision.changed) {
                    // Вид или серьёзность сменились — один раз: дальше проверки того же вида шаг не пишут.
                    await this.incidents.setKind(reach.uuid, decision.kind, decision.severity);
                    await this.incidents.appendStep(reach.uuid, {
                        at,
                        step: 'outside_check',
                        tone: 'bad',
                        data: stepData(brief),
                    });
                }
                return;
            case 'wait_online':
                if (!reach || reach.details.portBack) return;
                await this.incidents.patchDetails(reach.uuid, { portBack: true });
                await this.incidents.appendStep(reach.uuid, {
                    at,
                    step: 'port_back_online_low',
                    tone: 'warn',
                    data: { online: node.online, need: decision.need, ...stepData(brief) },
                });
                return;
            case 'close':
                if (!reach) return;
                await this.handlers.resolve(
                    reach,
                    'auto',
                    {
                        at,
                        step: 'reach_back',
                        tone: 'good',
                        data: { online: node.online, ...stepData(brief) },
                    },
                    { checkBack: brief, onlineNow: node.online },
                );
                return;
            default:
                return;
        }
    }

    private async closedByHandRecently(nodeUuid: string, kind: TWaveReachKind): Promise<boolean> {
        const last = await this.incidents.recentlyResolved(
            nodeUuid,
            kind,
            new Date(Date.now() - MANUAL_QUIET_MS),
        );
        return !!last?.resolvedBy?.startsWith('manual:');
    }
}
