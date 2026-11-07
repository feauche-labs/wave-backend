import { IWaveMonitorSettings } from './wave-monitor.settings';
import {
    IWaveMonitorNode,
    IWaveNodeOverrides,
    IWaveOpenIncident,
    IWaveTimelineStep,
    TWaveIncidentKind,
    TWaveMonitorAction,
    TWaveResourceKind,
    TWaveTimelineTone,
    WAVE_RESOURCE_KINDS,
} from './wave-monitor.types';

interface IResourceWatch {
    /** С какого момента выше порога / в норме (мс). */
    ok: null | number;
    over: null | number;
    peak: number;
}

interface INodeWatch {
    /** Закрыто вручную, пока проблема ещё есть, — не открываем заново, пока она не пройдёт. */
    disarmed: Set<TWaveIncidentKind>;
    downSince: null | number;
    downStreak: number;
    dropLow: null | number;
    dropOkStreak: number;
    dropStreak: number;
    /** Онлайн за последние минуты на связи — «онлайн до сбоя». */
    recentOnline: { at: number; value: number }[];
    res: Record<TWaveResourceKind, IResourceWatch>;
    upStreak: number;
}

/** Выше порога — тревога; ниже порога на 10 % — норма; между ними — ничего не меняем (без «дребезга»). */
export const HYSTERESIS = 0.9;
/** Онлайн вернулся — столько проверок подряд, прежде чем закрыть событие. */
const ONLINE_BACK_CHECKS = 3;
const RECENT_ONLINE_MS = 3 * 60_000;

const round = (value: number, digits = 0) => {
    const k = 10 ** digits;
    return Math.round(value * k) / k;
};

/**
 * Wave: логика мониторинга нод — без базы и Telegram, только «что изменилось → какие события открыть и закрыть».
 * Держит в памяти счётчики подтверждения по каждой ноде; после перезапуска панели они начинаются заново,
 * а открытые события берутся из базы.
 */
export class WaveMonitorLogic {
    private readonly watches = new Map<string, INodeWatch>();
    /** События, открытые на прошлом шаге: пропало, а мы его не закрывали — значит, закрыли вручную. */
    private known = new Map<string, { kind: TWaveIncidentKind; nodeUuid: string }>();
    private resolvedByUs = new Set<string>();
    /** Открыто нами на прошлом шаге («нода|вид») — uuid ещё не знаем, но закрыть вручную уже могли. */
    private openedByUs = new Set<string>();

    public evaluate(input: {
        /** «Обычный» онлайн ноды за последний час (из поминутных замеров). */
        baselines: Map<string, number>;
        nodes: IWaveMonitorNode[];
        now: Date;
        open: IWaveOpenIncident[];
        overrides: Map<string, IWaveNodeOverrides>;
        settings: IWaveMonitorSettings;
    }): TWaveMonitorAction[] {
        const { nodes, open, settings, now } = input;
        this.detectManualCloses(open);

        const actions: TWaveMonitorAction[] = [];
        const at = now.toISOString();
        const resolve = (
            incident: IWaveOpenIncident,
            reason: Extract<TWaveMonitorAction, { type: 'resolve' }>['reason'],
            step: IWaveTimelineStep,
            details?: Record<string, unknown>,
        ) => {
            this.resolvedByUs.add(incident.uuid);
            actions.push({ type: 'resolve', incident, reason, step, details });
        };
        const stepOf = (
            step: string,
            tone: TWaveTimelineTone,
            data?: IWaveTimelineStep['data'],
        ) => ({
            at,
            step,
            tone,
            ...(data ? { data } : {}),
        });

        const byNode = new Map<string, Map<TWaveIncidentKind, IWaveOpenIncident>>();
        for (const incident of open) {
            if (!incident.nodeUuid || incident.kind === 'wave') continue;
            const map = byNode.get(incident.nodeUuid) ?? new Map();
            map.set(incident.kind, incident);
            byNode.set(incident.nodeUuid, map);
        }

        // Нода удалена — её события закрываем.
        const alive = new Set(nodes.map((node) => node.uuid));
        for (const [nodeUuid, incidents] of byNode) {
            if (alive.has(nodeUuid)) continue;
            for (const incident of incidents.values()) {
                resolve(incident, 'deleted', stepOf('closed_deleted', 'info'));
            }
        }
        for (const nodeUuid of this.watches.keys()) {
            if (!alive.has(nodeUuid)) this.watches.delete(nodeUuid);
        }

        for (const node of nodes) {
            const incidents =
                byNode.get(node.uuid) ?? new Map<TWaveIncidentKind, IWaveOpenIncident>();

            if (!settings.enabled || node.isDisabled || node.maintenance) {
                const reason = !settings.enabled
                    ? 'check_disabled'
                    : node.isDisabled
                      ? 'disabled'
                      : 'maintenance';
                const step = !settings.enabled
                    ? 'closed_monitoring_off'
                    : node.isDisabled
                      ? 'closed_disabled'
                      : 'closed_maintenance';
                for (const incident of incidents.values()) {
                    resolve(incident, reason, stepOf(step, 'info'));
                }
                this.watches.delete(node.uuid);
                continue;
            }

            this.evaluateNode({
                actions,
                baseline: input.baselines.get(node.uuid),
                incidents,
                node,
                now: now.getTime(),
                overrides: input.overrides.get(node.uuid) ?? {},
                resolve,
                settings,
                stepOf,
            });
        }

        for (const action of actions) {
            if (action.type === 'open') this.openedByUs.add(`${action.node.uuid}|${action.kind}`);
        }
        return actions;
    }

    /**
     * Закрыто вручную, пока проблема была, — не открывать заново, пока она не пройдёт. Нужно после перезапуска
     * панели: память монитора начинается заново, а ручные закрытия лежат в базе.
     */
    public disarm(nodeUuid: string, kind: TWaveIncidentKind): void {
        this.watch(nodeUuid).disarmed.add(kind);
    }

    /** Сколько человек было на ноде перед сбоем — наибольший онлайн за последние минуты на связи. */
    public onlineBefore(nodeUuid: string): null | number {
        const recent = this.watches.get(nodeUuid)?.recentOnline ?? [];
        return recent.length ? Math.max(...recent.map((item) => item.value)) : null;
    }

    private evaluateNode(ctx: {
        actions: TWaveMonitorAction[];
        baseline: number | undefined;
        incidents: Map<TWaveIncidentKind, IWaveOpenIncident>;
        node: IWaveMonitorNode;
        now: number;
        overrides: IWaveNodeOverrides;
        resolve: (
            incident: IWaveOpenIncident,
            reason: Extract<TWaveMonitorAction, { type: 'resolve' }>['reason'],
            step: IWaveTimelineStep,
            details?: Record<string, unknown>,
        ) => void;
        settings: IWaveMonitorSettings;
        stepOf: (
            step: string,
            tone: TWaveTimelineTone,
            data?: IWaveTimelineStep['data'],
        ) => IWaveTimelineStep;
    }): void {
        const { actions, incidents, node, now, resolve, settings: s, stepOf } = ctx;
        const w = this.watch(node.uuid);

        // ── Связь ───────────────────────────────────────────────────────────────────────
        if (!node.isConnected) {
            if (w.downStreak === 0) w.downSince = now;
            w.downStreak++;
            w.upStreak = 0;

            const down = incidents.get('node_down');
            if (!down && !w.disarmed.has('node_down') && w.downStreak >= s.downConfirmChecks) {
                const since = w.downSince ?? now;
                actions.push({
                    type: 'open',
                    kind: 'node_down',
                    node,
                    openedAt: new Date(since),
                    details: {
                        reason: node.lastStatusMessage,
                        onlineBefore: this.onlineBefore(node.uuid),
                        address: node.port ? `${node.address}:${node.port}` : node.address,
                    },
                    timeline: [
                        {
                            at: new Date(since).toISOString(),
                            step: 'stopped',
                            tone: 'bad',
                            data: { reason: node.lastStatusMessage },
                        },
                        stepOf('confirmed', 'bad', { checks: w.downStreak }),
                    ],
                });
                // Нагрузку и онлайн упавшей ноды не измерить — их события закрываем.
                for (const kind of [...WAVE_RESOURCE_KINDS, 'online_drop'] as const) {
                    const incident = incidents.get(kind);
                    if (incident)
                        resolve(incident, 'node_down', stepOf('closed_node_down', 'info'));
                }
            }

            for (const kind of WAVE_RESOURCE_KINDS) w.res[kind] = { over: null, ok: null, peak: 0 };
            w.dropStreak = 0;
            w.dropOkStreak = 0;
            return;
        }

        w.upStreak++;
        w.downStreak = 0;
        w.downSince = null;
        w.disarmed.delete('node_down');
        if (node.online !== null) {
            w.recentOnline.push({ at: now, value: node.online });
            w.recentOnline = w.recentOnline.filter((item) => now - item.at <= RECENT_ONLINE_MS);
        }

        const down = incidents.get('node_down');
        if (down && w.upStreak >= s.downRecoveryChecks) {
            const downForSec = Math.max(0, Math.round((now - down.openedAt.getTime()) / 1000));
            resolve(
                down,
                'auto',
                stepOf('recovered', 'good', {
                    checks: w.upStreak,
                    downForSec,
                    online: node.online,
                }),
                { downForSec, onlineNow: node.online },
            );
        }

        // ── Нагрузка, память, канал ─────────────────────────────────────────────────────
        const ov = ctx.overrides;
        const measure: Record<
            TWaveResourceKind,
            { enabled: boolean; reading: null | { threshold: number; value: number } }
        > = {
            cpu_high: {
                enabled: s.cpuEnabled,
                reading:
                    node.load1 !== null && node.cpus
                        ? {
                              value: node.load1 / node.cpus,
                              threshold: ov.cpuLoadPerCore ?? s.cpuLoadPerCore,
                          }
                        : null,
            },
            mem_high: {
                enabled: s.memEnabled,
                reading:
                    node.memUsed !== null && node.memTotal
                        ? {
                              value: (node.memUsed / node.memTotal) * 100,
                              threshold: ov.memPercent ?? s.memPercent,
                          }
                        : null,
            },
            channel_high: {
                enabled: s.channelEnabled && !!ov.channelMbps,
                reading:
                    ov.channelMbps && node.rxBps !== null && node.txBps !== null
                        ? {
                              value: (((node.rxBps + node.txBps) * 8) / 1e6 / ov.channelMbps) * 100,
                              threshold: s.channelPercent,
                          }
                        : null,
            },
        };

        const holdMs = s.resourceMinutes * 60_000;
        for (const kind of WAVE_RESOURCE_KINDS) {
            const r = w.res[kind];
            const incident = incidents.get(kind);
            const { enabled, reading } = measure[kind];

            if (!enabled) {
                if (incident)
                    resolve(incident, 'check_disabled', stepOf('closed_check_disabled', 'info'));
                w.res[kind] = { over: null, ok: null, peak: 0 };
                continue;
            }
            // Нет свежих цифр (кэш ещё не обновился) — ждём, ничего не решаем.
            if (!reading) continue;

            const value = reading.value;
            const digits = kind === 'cpu_high' ? 2 : 0;
            if (value >= reading.threshold) {
                r.ok = null;
                r.over ??= now;
                r.peak = Math.max(r.peak, value);
                if (!incident && !w.disarmed.has(kind) && now - r.over >= holdMs) {
                    actions.push({
                        type: 'open',
                        kind,
                        node,
                        openedAt: new Date(r.over),
                        details: {
                            value: round(value, digits),
                            threshold: reading.threshold,
                            peak: round(r.peak, digits),
                            ...(kind === 'channel_high' ? { limitMbps: ov.channelMbps } : {}),
                        },
                        timeline: [
                            {
                                at: new Date(r.over).toISOString(),
                                step: 'over',
                                tone: 'warn',
                                data: { value: round(value, digits), threshold: reading.threshold },
                            },
                            stepOf('over_confirmed', 'warn', { minutes: s.resourceMinutes }),
                        ],
                    });
                }
            } else if (value < reading.threshold * HYSTERESIS) {
                r.over = null;
                w.disarmed.delete(kind);
                if (incident) {
                    r.ok ??= now;
                    if (now - r.ok >= holdMs) {
                        const peak = round(
                            Math.max(r.peak, Number(incident.details.peak ?? 0)),
                            digits,
                        );
                        resolve(
                            incident,
                            'auto',
                            stepOf('normal', 'good', { value: round(value, digits), peak }),
                            { peak, valueNow: round(value, digits) },
                        );
                        w.res[kind] = { over: null, ok: null, peak: 0 };
                    }
                } else {
                    w.res[kind] = { over: null, ok: null, peak: 0 };
                }
            } else {
                // Между нормой и порогом: не копим ни тревогу, ни возврат.
                r.over = null;
                r.ok = null;
            }
        }

        // ── Онлайн ──────────────────────────────────────────────────────────────────────
        const drop = incidents.get('online_drop');
        if (!s.onlineEnabled) {
            if (drop) resolve(drop, 'check_disabled', stepOf('closed_check_disabled', 'info'));
            w.dropStreak = 0;
            w.dropOkStreak = 0;
            w.dropLow = null;
            return;
        }
        if (node.online === null) return;

        const base = drop ? Number(drop.details.baseline) : ctx.baseline;
        if (base === undefined || !Number.isFinite(base) || base < s.onlineMin) {
            w.dropStreak = 0;
            return;
        }

        const online = node.online;
        if (online <= base * (1 - s.onlineDropPercent / 100)) {
            w.dropStreak++;
            w.dropOkStreak = 0;
            w.dropLow = Math.min(w.dropLow ?? online, online);
            // Открыто «похоже на блокировку» или «порт не отвечает» — падение онлайна уже объяснено им.
            const explained = incidents.has('node_blocked') || incidents.has('server_down');
            if (
                !drop &&
                !explained &&
                !w.disarmed.has('online_drop') &&
                w.dropStreak >= s.onlineConfirmChecks
            ) {
                actions.push({
                    type: 'open',
                    kind: 'online_drop',
                    node,
                    openedAt: new Date(now),
                    details: { baseline: Math.round(base), low: online },
                    timeline: [
                        stepOf('drop', 'warn', {
                            baseline: Math.round(base),
                            now: online,
                            percent: Math.round((1 - online / base) * 100),
                        }),
                    ],
                });
            }
            return;
        }

        w.dropStreak = 0;
        const back = online >= base * (s.onlineRecoveryPercent / 100);
        if (drop) {
            if (!back) {
                w.dropOkStreak = 0;
                return;
            }
            w.dropOkStreak++;
            if (w.dropOkStreak >= ONLINE_BACK_CHECKS) {
                const low = Math.min(w.dropLow ?? online, Number(drop.details.low ?? online));
                resolve(
                    drop,
                    'auto',
                    stepOf('online_back', 'good', { now: online, baseline: Math.round(base), low }),
                    { low, onlineNow: online },
                );
                w.dropOkStreak = 0;
                w.dropLow = null;
            }
        } else if (back) {
            w.disarmed.delete('online_drop');
            w.dropLow = null;
        }
    }

    private detectManualCloses(open: IWaveOpenIncident[]): void {
        const current = new Set(open.map((incident) => incident.uuid));
        for (const [uuid, { nodeUuid, kind }] of this.known) {
            if (!current.has(uuid) && !this.resolvedByUs.has(uuid)) {
                this.watch(nodeUuid).disarmed.add(kind);
            }
        }
        const openKeys = new Set(open.map((incident) => `${incident.nodeUuid}|${incident.kind}`));
        for (const key of this.openedByUs) {
            if (openKeys.has(key)) continue;
            const [nodeUuid, kind] = key.split('|') as [string, TWaveIncidentKind];
            this.watch(nodeUuid).disarmed.add(kind);
        }
        this.openedByUs.clear();
        this.known = new Map(
            open
                .filter((incident) => incident.nodeUuid && incident.kind !== 'wave')
                .map((incident) => [
                    incident.uuid,
                    { nodeUuid: incident.nodeUuid as string, kind: incident.kind },
                ]),
        );
        this.resolvedByUs.clear();
    }

    private watch(nodeUuid: string): INodeWatch {
        let w = this.watches.get(nodeUuid);
        if (!w) {
            w = {
                disarmed: new Set(),
                downSince: null,
                downStreak: 0,
                dropLow: null,
                dropOkStreak: 0,
                dropStreak: 0,
                recentOnline: [],
                res: {
                    cpu_high: { over: null, ok: null, peak: 0 },
                    mem_high: { over: null, ok: null, peak: 0 },
                    channel_high: { over: null, ok: null, peak: 0 },
                },
                upStreak: 0,
            };
            this.watches.set(nodeUuid, w);
        }
        return w;
    }
}
