import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { NodesSystemCacheService } from '../../nodes/nodes-system-cache.service';
import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { bsVerdict } from '../integrations/wave-bs.logic';
import { dpiVerdict } from '../integrations/wave-dpi.logic';
import { IWaveIncident, WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { incidentTitle, verdictText } from '../monitor/wave-monitor.messages';
import { maintenanceActive } from '../monitor/wave-monitor.types';
import { WaveNodeMetricsService } from '../monitor/wave-node-metrics.service';
import { hostsWithNodes } from '../nodes/wave-host-nodes';
import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { WaveScenarioRunsService } from '../scenarios/wave-scenario-runs.service';
import { WaveScenarioSettingsService } from '../scenarios/wave-scenario-settings.service';
import { WaveStatsService } from '../stats/wave-stats.service';
import { iso, gb, LINKS, mbps, note, num, round } from './wave-assistant.sanitize';

type TNodeRow = Awaited<ReturnType<WaveAssistantFleetReader['allNodes']>>[number];

const NODE_SELECT = {
    uuid: true,
    name: true,
    address: true,
    port: true,
    countryCode: true,
    isConnected: true,
    isConnecting: true,
    isDisabled: true,
    lastStatusChange: true,
    lastStatusMessage: true,
    note: true,
    tags: true,
    ips: true,
    trafficUsedBytes: true,
    trafficLimitBytes: true,
    isTrafficTrackingActive: true,
    trafficResetDay: true,
    viewPosition: true,
    provider: { select: { name: true } },
    activeConfigProfile: { select: { uuid: true, name: true } },
} as const;

const TRIGGER_NAMES: Record<string, string> = {
    node_down: 'нода не на связи',
    node_blocked: 'похоже на блокировку (из России не открывается)',
    server_down: 'порт не отвечает нигде',
    online_drop: 'упал онлайн',
    overload: 'перегрузка (нагрузка, память, канал)',
};

/** Шаги хронологии события — коротко по-русски (данные шага — рядом, если нужны подробности). */
const STEP_TEXT: Record<string, string> = {
    stopped: 'нода перестала отвечать панели',
    confirmed: 'сбой подтверждён повторными замерами',
    recovered: 'нода снова на связи',
    over: 'значение выше порога',
    over_confirmed: 'превышение держится — событие открыто',
    normal: 'значение вернулось в норму',
    drop: 'онлайн резко упал',
    online_back: 'онлайн вернулся',
    outside_check: 'проверка снаружи (Check-Host)',
    address_changed: 'адрес ноды сменился',
    port_back_online_low: 'порт снова открывается, но онлайн ещё низкий',
    reach_back: 'адрес снова открывается',
    closed_manual: 'закрыто вручную',
    closed_node_down: 'закрыто: нода не на связи (это отдельное событие)',
    closed_deleted: 'закрыто: нода удалена',
    closed_monitoring_off: 'закрыто: мониторинг выключен',
    closed_disabled: 'закрыто: нода выключена',
    closed_maintenance: 'закрыто: нода на обслуживании',
    closed_check_disabled: 'закрыто: проверка выключена',
    reserve_switched: 'нода переключена на резервный IP',
    scenario: 'шаг сценария',
    dpi_started: 'запущена проверка DPI Checker',
    dpi_result: 'итог проверки DPI Checker',
    bs_result: 'итог проверки BS Checker',
    joined_wave: 'вошло в волну (сбой сразу у нескольких нод)',
    wave_start: 'началась волна',
    wave_join: 'к волне присоединилась нода',
    wave_node_back: 'нода волны вернулась',
    wave_node_closed: 'событие ноды в волне закрыто',
    wave_end: 'волна закончилась',
};

function stepText(step: { step: string; data?: Record<string, unknown> }): string {
    if (step.step.startsWith('dns_')) return `DNS-записи: ${step.step.slice(4)}`;
    return STEP_TEXT[step.step] ?? step.step;
}

const statusOf = (node: Pick<TNodeRow, 'isConnected' | 'isConnecting' | 'isDisabled'>) =>
    node.isDisabled
        ? 'выключена'
        : node.isConnected
          ? 'на связи'
          : node.isConnecting
            ? 'подключается'
            : 'не на связи';

const stripQuotes = (value: null | string) => (value ? value.replace(/^"(.*)"$/s, '$1') : null);

function reserveIps(ips: unknown): string[] {
    if (!Array.isArray(ips)) return [];
    return ips
        .filter(
            (item) =>
                item &&
                typeof item === 'object' &&
                (item as { status?: unknown }).status === 'RESERVE',
        )
        .map((item) => String((item as { ip?: unknown }).ip ?? ''))
        .filter(Boolean);
}

/** SNI из входа Xray: имена маскировки Reality или имя TLS — без ключей. */
function sniOf(raw: unknown): string[] {
    const stream = ((raw ?? {}) as Record<string, unknown>).streamSettings as
        | Record<string, unknown>
        | undefined;
    const reality = stream?.realitySettings as Record<string, unknown> | undefined;
    const tls = stream?.tlsSettings as Record<string, unknown> | undefined;
    const names = [
        ...(Array.isArray(reality?.serverNames) ? reality.serverNames : []),
        ...(typeof tls?.serverName === 'string' ? [tls.serverName] : []),
    ];
    return names.filter((name): name is string => typeof name === 'string').slice(0, 5);
}

function eventBrief(incident: IWaveIncident) {
    const details = incident.details ?? {};
    const brief: Record<string, unknown> = {};
    for (const key of [
        'reason',
        'value',
        'threshold',
        'peak',
        'baseline',
        'low',
        'onlineBefore',
        'onlineNow',
        'limitMbps',
    ]) {
        if (details[key] !== undefined && details[key] !== null) brief[key] = details[key];
    }
    const check = (details.check ?? details.outside) as { verdict?: string } | undefined;
    if (check?.verdict) brief.checkHost = verdictText(check.verdict);
    if (details.payment) brief.payment = details.payment;
    return brief;
}

function eventItem(incident: IWaveIncident) {
    return {
        title: incidentTitle(incident.kind),
        kind: incident.kind,
        link: LINKS.event(incident.uuid),
        node: incident.nodeName ?? incident.groupName,
        nodeLink: incident.nodeUuid ? LINKS.node(incident.nodeUuid) : null,
        severity: incident.severity === 'crit' ? 'критичное' : 'предупреждение',
        status: incident.status === 'open' ? 'активно' : 'завершено',
        openedAt: iso(incident.openedAt),
        resolvedAt: iso(incident.resolvedAt),
        resolvedBy: incident.resolvedBy,
        brief: eventBrief(incident),
    };
}

/**
 * Чтение нод, событий, метрик и сценариев для ассистента. Только база и Redis (горячий кэш нод) — без внешних
 * сервисов и без записей. Секретов нод (ключ ноды, прокси с паролем, ключи Reality) здесь нет.
 */
@Injectable()
export class WaveAssistantFleetReader {
    constructor(
        private readonly prisma: PrismaService,
        private readonly hot: NodesSystemCacheService,
        private readonly incidents: WaveIncidentsService,
        private readonly metrics: WaveNodeMetricsService,
        private readonly monitor: WaveMonitorSettingsService,
        private readonly folders: WaveNodeFoldersService,
        private readonly checks: WaveNodeChecksService,
        private readonly scenarioSettings: WaveScenarioSettingsService,
        private readonly runs: WaveScenarioRunsService,
        private readonly stats: WaveStatsService,
    ) {}

    public allNodes() {
        return this.prisma.nodes.findMany({
            select: NODE_SELECT,
            orderBy: { viewPosition: 'asc' },
        });
    }

    private async setting<T>(key: string): Promise<null | T> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key } });
        return (row?.value ?? null) as null | T;
    }

    /** Нода по имени, UUID или адресу; часть имени — если такая одна. */
    public async findNode(query: string): Promise<null | TNodeRow> {
        const nodes = await this.allNodes();
        const q = query.trim().toLowerCase().replace(/^«|»$/g, '');
        if (!q) return null;
        return (
            nodes.find((node) => node.uuid === q) ??
            nodes.find((node) => node.name.toLowerCase() === q) ??
            nodes.find((node) => node.address.toLowerCase() === q) ??
            (() => {
                const partial = nodes.filter((node) => node.name.toLowerCase().includes(q));
                return partial.length === 1 ? partial[0] : null;
            })()
        );
    }

    public async nodeNames(): Promise<string[]> {
        return (await this.allNodes()).map((node) => node.name);
    }

    private async whitelist(): Promise<Set<string>> {
        const value = await this.setting<unknown>('nodes.whitelist');
        return new Set(
            Array.isArray(value)
                ? value.filter((item): item is string => typeof item === 'string')
                : [],
        );
    }

    /** Строка ноды для списков: состояние, онлайн, нагрузка, провайдер, папка, БС, активные события. */
    private async rows(nodes: TNodeRow[]) {
        const [hot, whitelist, folders, maintenance, open] = await Promise.all([
            this.hot.getMany(nodes),
            this.whitelist(),
            this.folders.get().catch(() => null),
            this.monitor.maintenance().catch(() => new Map()),
            this.incidents
                .list({ filter: 'active', size: 200 })
                .catch(() => ({ items: [] as IWaveIncident[] })),
        ]);
        const folderOf = new Map<string, string>();
        if (folders)
            for (const [nodeUuid, folderId] of Object.entries(folders.placement ?? {})) {
                const folder = folders.folders.find((item) => item.id === folderId);
                if (folder) folderOf.set(nodeUuid, folder.name);
            }
        const eventsOf = new Map<string, string[]>();
        for (const incident of open.items)
            for (const item of [
                incident,
                ...((incident as { members?: IWaveIncident[] }).members ?? []),
            ]) {
                if (!item.nodeUuid || item.status !== 'open') continue;
                eventsOf.set(item.nodeUuid, [
                    ...(eventsOf.get(item.nodeUuid) ?? []),
                    incidentTitle(item.kind),
                ]);
            }
        const now = Date.now();
        return nodes.map((node) => {
            const cache = hot.get(node.uuid);
            const live = node.isConnected && cache?.system;
            const info = live ? cache.system!.info : null;
            const stats = live ? cache.system!.stats : null;
            const memoryTotal =
                info?.memoryTotal ?? (stats ? stats.memoryUsed + stats.memoryFree : null);
            return {
                name: node.name,
                link: LINKS.node(node.uuid),
                country: node.countryCode !== 'XX' ? node.countryCode : null,
                address: node.address,
                status: statusOf(node),
                maintenance: maintenanceActive(maintenance.get(node.uuid), now)
                    ? 'на обслуживании'
                    : undefined,
                online: node.isConnected ? (cache?.onlineUsers ?? 0) : null,
                loadPerCore: stats && info?.cpus ? round(stats.loadAvg[0] / info.cpus, 2) : null,
                memoryPercent:
                    stats && memoryTotal ? round((stats.memoryUsed / memoryTotal) * 100, 0) : null,
                rxMbps: stats?.interface ? mbps(stats.interface.rxBytesPerSec) : null,
                txMbps: stats?.interface ? mbps(stats.interface.txBytesPerSec) : null,
                xray: node.isConnected ? (cache?.versions?.xray ?? null) : null,
                provider: node.provider?.name ?? null,
                folder: folderOf.get(node.uuid) ?? null,
                tags: node.tags.length ? node.tags : undefined,
                bs: whitelist.has(node.uuid) ? 'сервер белого списка (БС)' : undefined,
                activeEvents: eventsOf.get(node.uuid),
                reserveIps: reserveIps(node.ips).length || undefined,
                trafficGb: gb(node.trafficUsedBytes),
                trafficLimitGb: num(node.trafficLimitBytes) ? gb(node.trafficLimitBytes) : null,
            };
        });
    }

    public async nodes(query?: string) {
        const all = await this.allNodes();
        const q = query?.trim().toLowerCase();
        const nodes = q
            ? all.filter(
                  (node) =>
                      node.name.toLowerCase().includes(q) ||
                      node.address.toLowerCase().includes(q) ||
                      node.tags.some((tag) => tag.toLowerCase().includes(q)) ||
                      (node.provider?.name ?? '').toLowerCase().includes(q),
              )
            : all;
        const rows = await this.rows(nodes);
        return {
            total: all.length,
            shown: rows.length,
            connected: all.filter((node) => node.isConnected).length,
            disabled: all.filter((node) => node.isDisabled).length,
            onlineUsers: rows.reduce((sum, row) => sum + (row.online ?? 0), 0),
            items: rows,
        };
    }

    public async node(query: string) {
        const node = await this.findNode(query);
        if (!node) return { error: `Нода «${query}» не найдена.`, nodes: await this.nodeNames() };
        const [
            [row],
            hot,
            inbounds,
            hosts,
            events,
            rule,
            runs,
            baselines,
            series,
            overrides,
            maintenance,
            port,
        ] = await Promise.all([
            this.rows([node]),
            this.hot.getOne(node.uuid),
            this.prisma.configProfileInboundsToNodes.findMany({
                where: { nodeUuid: node.uuid },
                select: {
                    configProfileInbounds: {
                        select: {
                            tag: true,
                            type: true,
                            network: true,
                            security: true,
                            port: true,
                            rawInbound: true,
                        },
                    },
                },
            }),
            hostsWithNodes(this.prisma).catch(() => []),
            this.incidents.list({ filter: 'all', nodeUuid: node.uuid, size: 10 }),
            this.scenarioSettings.nodeRule(node.uuid).catch(() => null),
            this.runs.list({ node: node.uuid, size: 5 }).catch(() => ({ items: [], total: 0 })),
            this.metrics.baselines().catch(() => new Map<string, number>()),
            this.metrics.series(node.uuid, '24h').catch(() => []),
            this.monitor.overrides().catch(() => new Map()),
            this.monitor.maintenance().catch(() => new Map()),
            this.checks.portFor(node.uuid).catch(() => null),
        ]);
        const latest = await this.latestChecks(node.uuid, node.address);
        const info = node.isConnected ? hot.system?.info : null;
        const stats = node.isConnected ? hot.system?.stats : null;
        const ownHosts = hosts.filter((host) => host.nodeUuids.includes(node.uuid));
        const hostRows = ownHosts.length
            ? await this.prisma.hosts.findMany({
                  where: { uuid: { in: ownHosts.map((host) => host.uuid) } },
                  select: {
                      uuid: true,
                      remark: true,
                      address: true,
                      port: true,
                      sni: true,
                      securityLayer: true,
                      isDisabled: true,
                      isHidden: true,
                  },
              })
            : [];
        const online = series
            .map((point) => point.online)
            .filter((value): value is number => typeof value === 'number');
        const loads = series
            .map((point) => point.load)
            .filter((value): value is number => typeof value === 'number');
        const pause = maintenance.get(node.uuid);
        return {
            ...row,
            uuid: node.uuid,
            clientPort: port,
            panelPort: node.port,
            since: iso(node.lastStatusChange),
            lastError: node.isConnected ? null : stripQuotes(node.lastStatusMessage),
            note: note(node.note),
            system: info
                ? {
                      cpus: info.cpus,
                      cpuModel: info.cpuModel,
                      memoryTotalGb: gb(info.memoryTotal),
                      uptimeHours: stats ? round(stats.uptime / 3600, 1) : null,
                      xrayUptimeHours: round((hot.xrayUptime ?? 0) / 3600, 1),
                      loadAvg: stats?.loadAvg.map((value) => round(value, 2)),
                  }
                : null,
            profile: node.activeConfigProfile
                ? {
                      name: node.activeConfigProfile.name,
                      link: LINKS.profile(node.activeConfigProfile.uuid),
                  }
                : null,
            inbounds: inbounds.map(({ configProfileInbounds: inbound }) => ({
                tag: inbound.tag,
                protocol: inbound.type,
                network: inbound.network,
                security: inbound.security,
                port: inbound.port,
                sni: sniOf(inbound.rawInbound),
            })),
            hosts: hostRows.map((host) => ({
                remark: host.remark,
                link: LINKS.host(host.uuid),
                address: host.address,
                port: host.port,
                sni: host.sni,
                security: host.securityLayer,
                disabled: host.isDisabled || undefined,
                hidden: host.isHidden || undefined,
                sharedWithOtherNodes:
                    (ownHosts.find((item) => item.uuid === host.uuid)?.nodeUuids.length ?? 1) > 1 ||
                    undefined,
            })),
            checks: latest,
            events: events.items.map(eventItem),
            scenario: {
                ownRules: rule,
                runs: runs.items.map((run) => ({
                    trigger: TRIGGER_NAMES[run.trigger] ?? run.trigger,
                    status: run.status,
                    outcome: run.outcome,
                    at: run.createdAt,
                    steps: run.steps.map((step) => `${step.step}: ${step.code}`),
                })),
                link: LINKS.scenarios(),
            },
            reserveIps: reserveIps(node.ips),
            maintenance: maintenanceActive(pause, Date.now())
                ? { since: pause?.since, until: pause?.until ?? null }
                : null,
            thresholds: overrides.get(node.uuid) ?? null,
            usualOnline: baselines.get(node.uuid) ?? null,
            last24h: series.length
                ? {
                      onlineMax: online.length ? Math.max(...online) : null,
                      onlineMin: online.length ? Math.min(...online) : null,
                      loadPerCoreMax: loads.length ? round(Math.max(...loads), 2) : null,
                  }
                : null,
            trafficResetDay: node.isTrafficTrackingActive ? node.trafficResetDay : null,
        };
    }

    /** «Последние проверки» ноды: Check-Host по нынешнему адресу, DPI Checker и BS Checker — итог и когда. */
    private async latestChecks(nodeUuid: string, address: string) {
        const [good, any, dpi, bs] = await Promise.all([
            this.checks.latestGood(nodeUuid, [address]).catch(() => new Map()),
            this.checks.latest(nodeUuid, [address]).catch(() => new Map()),
            this.prisma.waveDpiCheck.findFirst({
                where: { nodeUuid, status: { not: 'cancelled' } },
                orderBy: { createdAt: 'desc' },
                select: {
                    status: true,
                    success: true,
                    total: true,
                    unknown: true,
                    mode: true,
                    source: true,
                    createdAt: true,
                    cost: true,
                },
            }),
            this.prisma.waveBsRun.findFirst({
                where: { nodeUuid, status: { not: 'ready' } },
                orderBy: { createdAt: 'desc' },
                select: { status: true, rows: true, createdAt: true, target: true },
            }),
        ]);
        const check = good.get(address) ?? any.get(address) ?? null;
        return {
            checkHost: check
                ? {
                      at: check.at,
                      verdict: verdictText(check.verdict),
                      confirmed: check.confirmed || undefined,
                      error: check.error ?? undefined,
                      ports: (check.ports ?? []).map((port: Record<string, unknown>) => ({
                          port: port.port,
                          russia: `${port.ruOk} из ${port.ruTotal}`,
                          otherCountries: `${port.foreignOk} из ${port.foreignTotal}`,
                      })),
                  }
                : null,
            dpi: dpi
                ? {
                      at: iso(dpi.createdAt),
                      verdict: dpiVerdict(dpi).text,
                      mode: dpi.mode === 'vpn' ? 'по ключу VPN' : 'по IP',
                      costUsd: dpi.cost,
                  }
                : null,
            bs: bs
                ? {
                      at: iso(bs.createdAt),
                      status: bs.status,
                      verdict: bsVerdict((Array.isArray(bs.rows) ? bs.rows : []) as never).text,
                      target: bs.target,
                  }
                : null,
        };
    }

    public async metricsOf(query: null | string, period: '1h' | '24h' | '30d' | '7d') {
        if (query) {
            const node = await this.findNode(query);
            if (!node)
                return { error: `Нода «${query}» не найдена.`, nodes: await this.nodeNames() };
            const nodePeriod = period === '30d' ? '7d' : period;
            const series = await this.metrics.series(node.uuid, nodePeriod);
            return {
                node: node.name,
                link: LINKS.node(node.uuid),
                period: nodePeriod,
                note:
                    period === '30d'
                        ? 'по ноде история хранится по часам; показаны 7 дней'
                        : undefined,
                points: thin(series, 48).map((point) => ({
                    at: point.at,
                    online: point.online,
                    loadPerCore: round(point.load, 2),
                    memoryPercent: round(point.memPercent, 0),
                    rxMbps: mbps(point.rxBps),
                    txMbps: mbps(point.txBps),
                    upPercent: round(point.upPercent, 0),
                })),
            };
        }
        if (period === '1h' || period === '24h') {
            const now = await this.stats.now(period);
            return {
                fleet: true,
                period,
                nodes: now.nodes,
                onlineNow: now.online.now,
                usualOnline: now.online.typical,
                trafficTodayGb: gb(now.traffic.today),
                trafficYesterdayGb: gb(now.traffic.yesterday),
                rxMbps: mbps(now.traffic.rxBps),
                txMbps: mbps(now.traffic.txBps),
                loadPerCore: round(now.loadPerCore, 2),
                points: thin(now.series, 48).map((point) => ({
                    at: point.t,
                    online: point.online,
                    rxMbps: mbps(point.rxBps),
                    txMbps: mbps(point.txBps),
                })),
            };
        }
        const days = period === '7d' ? 7 : 30;
        const stats = await this.stats.stats(days);
        return {
            fleet: true,
            period,
            online: {
                peak: stats.online.peak,
                peakAt: stats.online.peakAt,
                average: round(stats.online.average, 0),
                minimum: stats.online.minimum,
            },
            trafficGb: gb(stats.traffic.total),
            trafficPreviousGb: gb(stats.traffic.previous),
            trafficByDay: stats.traffic.days.map((day) => ({ date: day.date, gb: gb(day.total) })),
            incidents: {
                count: stats.incidents.count,
                downtimeHours: round(stats.incidents.downtimeMs / 3_600_000, 1),
            },
            nodes: stats.nodes.map((node) => ({
                name: node.name,
                link: LINKS.node(node.uuid),
                trafficGb: gb(node.traffic),
                sharePercent: round(node.share, 1),
                peakOnline: node.peakOnline,
                uptimePercent: round(node.uptime, 1),
                incidents: node.incidents,
            })),
            busiestHours: stats.heatmap.peak,
            quietHours: stats.heatmap.quiet,
        };
    }

    public async capacity() {
        const capacity = await this.stats.capacity();
        return {
            days: capacity.days,
            limits: capacity.limits,
            nodes: capacity.rows.map((row) => ({
                name: row.name,
                link: LINKS.node(row.uuid),
                peakOnline: row.peakOnline,
                cpuPercentAtPeak: row.cpu,
                ramPercentAtPeak: row.ram,
                channelPercentAtPeak: row.channel,
                canAddUsers: row.extra,
                bottleneck: row.bottleneck,
                preliminary: row.preliminary || undefined,
                skipped: row.skipped ?? undefined,
            })),
        };
    }

    public async events(
        filter: 'active' | 'all' | 'resolved',
        query: null | string,
        limit: number,
    ) {
        const node = query ? await this.findNode(query) : null;
        const [list, summary] = await Promise.all([
            this.incidents.list({
                filter,
                ...(node ? { nodeUuid: node.uuid } : query ? { q: query } : {}),
                size: Math.min(Math.max(limit, 5), 50),
            }),
            this.incidents.summary(),
        ]);
        return {
            summary: {
                activeNow: summary.active,
                last7days: summary.week,
                closedByThemselves: summary.autoResolved,
                closedManually: summary.manual,
            },
            total: list.total,
            items: list.items.map((incident) => ({
                ...eventItem(incident),
                members: (incident as { members?: IWaveIncident[] }).members?.map(eventItem),
            })),
        };
    }

    public async event(id: string) {
        const incident = /^[0-9a-f-]{36}$/i.test(id) ? await this.incidents.get(id) : null;
        if (!incident)
            return { error: `Событие «${id}» не найдено. Возьмите ссылку из списка событий.` };
        const [members, similar, runs] = await Promise.all([
            incident.kind === 'wave' ? this.incidents.members(incident.uuid) : Promise.resolve([]),
            this.incidents.similar(incident).catch(() => []),
            this.runs.forIncident(incident.uuid).catch(() => []),
        ]);
        const node = incident.nodeUuid
            ? ((await this.allNodes()).find((item) => item.uuid === incident.nodeUuid) ?? null)
            : null;
        const [nodeRow] = node ? await this.rows([node]) : [null];
        // Куда ушло сообщение в Telegram (чат, тема) модели ни к чему.
        const { telegram: _telegram, ...details } = (incident.details ?? {}) as Record<
            string,
            unknown
        >;
        return {
            ...eventItem(incident),
            details,
            timeline: incident.timeline.map((step) => ({
                at: step.at,
                what: stepText(step),
                tone: step.tone,
                by: step.by,
                data: step.data,
            })),
            members: members.map(eventItem),
            nodeNow: nodeRow,
            checks: node ? await this.latestChecks(node.uuid, node.address) : null,
            scenario: runs.map((run) => ({
                trigger: TRIGGER_NAMES[run.trigger] ?? run.trigger,
                status: run.status,
                stage: run.stage,
                outcome: run.outcome,
                restore: run.restore,
                steps: run.steps.map((step) => ({
                    at: step.at,
                    step: step.step,
                    code: step.code,
                    result: step.result,
                })),
                hosts: run.holds?.map((hold) => ({
                    host: hold.hostName,
                    field: hold.field,
                    now: hold.after,
                })),
            })),
            similarLast7days: similar.map(eventItem),
        };
    }

    public async scenarios(query: null | string) {
        const node = query ? await this.findNode(query) : null;
        if (query && !node)
            return { error: `Нода «${query}» не найдена.`, nodes: await this.nodeNames() };
        const [settings, nodeRules, runs, holds, nodes] = await Promise.all([
            this.scenarioSettings.get(),
            this.scenarioSettings.nodeRules().catch(() => new Map()),
            this.runs.list({ ...(node ? { node: node.uuid } : {}), size: 15 }),
            this.prisma.waveScenarioHold.findMany({
                select: {
                    hostName: true,
                    field: true,
                    nodeUuid: true,
                    after: true,
                    createdAt: true,
                    error: true,
                },
                take: 50,
            }),
            this.allNodes(),
        ]);
        const nameOf = new Map(nodes.map((item) => [item.uuid, item.name]));
        return {
            link: LINKS.scenarios(),
            table: Object.entries(settings.rows ?? {}).map(([trigger, row]) => ({
                when: TRIGGER_NAMES[trigger] ?? trigger,
                ...(row as object),
            })),
            restoreAfterRecovery: settings.restore,
            skipDuringWave: settings.skipWave,
            brake: settings.brake,
            hostName: settings.name,
            nodeRules: [...nodeRules.entries()]
                .filter(([uuid]) => !node || uuid === node.uuid)
                .map(([uuid, rules]) => ({
                    node: nameOf.get(uuid) ?? uuid,
                    link: LINKS.node(uuid),
                    rules,
                })),
            runs: {
                total: runs.total,
                items: runs.items.map((run) => ({
                    node: run.nodeName,
                    trigger: TRIGGER_NAMES[run.trigger] ?? run.trigger,
                    status: run.status,
                    outcome: run.outcome,
                    restore: run.restore,
                    at: run.createdAt,
                    event: run.incidentUuid ? LINKS.event(run.incidentUuid) : null,
                    steps: run.steps.map((step) => `${step.step}: ${step.code}`),
                })),
            },
            hostsHeldNow: holds.map((hold) => ({
                host: hold.hostName,
                change:
                    hold.field === 'disabled'
                        ? 'отключён сценарием'
                        : `имя изменено на «${String(hold.after)}»`,
                node: hold.nodeUuid ? (nameOf.get(hold.nodeUuid) ?? null) : null,
                since: iso(hold.createdAt),
                error: hold.error ?? undefined,
            })),
        };
    }

    /** Коротко для сводки: ноды не на связи и активные события. */
    public async fleetSummary() {
        const [nodes, events, maintenance] = await Promise.all([
            this.allNodes(),
            this.incidents.list({ filter: 'active', size: 30 }),
            this.monitor.maintenance().catch(() => new Map()),
        ]);
        const now = Date.now();
        const hot = await this.hot.getMany(nodes);
        return {
            nodes: {
                total: nodes.length,
                connected: nodes.filter((node) => node.isConnected).length,
                disabled: nodes.filter((node) => node.isDisabled).length,
                maintenance: nodes.filter((node) =>
                    maintenanceActive(maintenance.get(node.uuid), now),
                ).length,
                onlineUsers: nodes.reduce(
                    (sum, node) =>
                        sum + (node.isConnected ? (hot.get(node.uuid)?.onlineUsers ?? 0) : 0),
                    0,
                ),
                notConnected: nodes
                    .filter((node) => !node.isConnected && !node.isDisabled)
                    .map((node) => ({
                        name: node.name,
                        link: LINKS.node(node.uuid),
                        since: iso(node.lastStatusChange),
                        error: stripQuotes(node.lastStatusMessage),
                    })),
            },
            events: { active: events.total, items: events.items.slice(0, 10).map(eventItem) },
        };
    }

    /** Данные для вопроса из окна ноды или со страницы события — метка и коротко, что там. */
    public async context(
        kind: 'event' | 'node',
        id: string,
    ): Promise<null | { brief: string; label: string }> {
        if (kind === 'node') {
            const node = (await this.allNodes()).find((item) => item.uuid === id);
            if (!node) return null;
            const [row] = await this.rows([node]);
            return {
                label: `Нода: ${node.name}`,
                brief: `Вопрос задан из окна ноды «${node.name}». Её данные сейчас: ${JSON.stringify(row)}. Подробности — инструментом get_node.`,
            };
        }
        const incident = await this.incidents.get(id).catch(() => null);
        if (!incident) return null;
        const title = `${incidentTitle(incident.kind)}${incident.nodeName ? ` · ${incident.nodeName}` : ''}`;
        return {
            label: `Событие: ${title}`,
            brief: `Вопрос задан со страницы события «${title}». Кратко: ${JSON.stringify(eventItem(incident))}. Хронология и проверки — инструментом get_event с id «${incident.uuid}».`,
        };
    }
}

/** Не больше max точек: каждая n-я, последняя — всегда. */
function thin<T>(points: T[], max: number): T[] {
    if (points.length <= max) return points;
    const step = Math.ceil(points.length / max);
    const out = points.filter((_, index) => index % step === 0);
    if (out.at(-1) !== points.at(-1)) out.push(points.at(-1) as T);
    return out;
}
