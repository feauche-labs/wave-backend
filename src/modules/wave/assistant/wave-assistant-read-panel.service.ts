import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveBackupsService } from '../backups/wave-backups.service';
import { WaveBillingService } from '../billing/wave-billing.service';
import { WaveDomainsService } from '../domains/wave-domains.service';
import { WaveBsPointsService } from '../integrations/wave-bs-points.service';
import { bsVerdict } from '../integrations/wave-bs.logic';
import { WaveDnsService } from '../integrations/wave-dns.service';
import { dpiVerdict } from '../integrations/wave-dpi.logic';
import { WaveIntegrationsService } from '../integrations/wave-integrations.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { hostsWithNodes } from '../nodes/wave-host-nodes';
import { storedSites } from '../sites/wave-sites.logic';
import { WaveEnvService } from '../wave-env.service';
import { waveLanguage } from '../wave-language';
import { gb, iso, LINKS, maskName, note, num, redact, round } from './wave-assistant.sanitize';

const INTEGRATION_NAMES: Record<string, string> = {
    dpi: 'DPI Checker',
    bschecker: 'BS Checker',
    cloudflare: 'Cloudflare (DNS)',
    regru: 'REG.RU (DNS)',
};

const STATUS_NAMES: Record<string, string> = {
    ACTIVE: 'активен',
    DISABLED: 'выключен',
    LIMITED: 'кончился трафик',
    EXPIRED: 'истёк срок',
};

const DUE_NAMES: Record<string, string> = {
    ok: 'оплачено',
    soon: 'скоро платить',
    today: 'платить сегодня',
    overdue: 'просрочено',
    archived: 'в архиве',
};

const KIND_NAMES: Record<string, string> = {
    server: 'сервер',
    rent: 'аренда (вход)',
    domain: 'домен',
    cert: 'сертификат',
    other: 'другое',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Сумма из копеек/центов. */
const money = (minor: bigint | null | number | undefined, currency: string) => {
    const value = num(minor);
    return value === null
        ? null
        : `${round(value / 100, 2)} ${currency === 'RUB' ? '₽' : currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency}`;
};

/**
 * Чтение пользователей, конфигурации, интеграций, оплат и настроек для ассистента. Без секретов: ключи и ссылки
 * подписок, UUID пользователей, пароли, токены, приватные ключи — не читаются вовсе или вычищаются.
 */
@Injectable()
export class WaveAssistantPanelReader {
    constructor(
        private readonly prisma: PrismaService,
        private readonly integrations: WaveIntegrationsService,
        private readonly dns: WaveDnsService,
        private readonly domains: WaveDomainsService,
        private readonly bsPoints: WaveBsPointsService,
        private readonly billing: WaveBillingService,
        private readonly backups: WaveBackupsService,
        private readonly env: WaveEnvService,
        private readonly monitor: WaveMonitorSettingsService,
    ) {}

    private async setting<T>(key: string): Promise<null | T> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key } });
        return (row?.value ?? null) as null | T;
    }

    // ── Пользователи ──

    private userSelect = {
        id: true,
        username: true,
        status: true,
        expireAt: true,
        trafficLimitBytes: true,
        trafficLimitStrategy: true,
        lastTrafficResetAt: true,
        subRevokedAt: true,
        tag: true,
        hwidDeviceLimit: true,
        createdAt: true,
        externalSquad: { select: { uuid: true, name: true } },
        traffic: {
            select: {
                usedTrafficBytes: true,
                lifetimeUsedTrafficBytes: true,
                onlineAt: true,
                firstConnectedAt: true,
                lastConnectedNode: { select: { uuid: true, name: true } },
            },
        },
    } as const;

    private userRow(user: {
        createdAt: Date;
        expireAt: Date;
        externalSquad: null | { name: string; uuid: string };
        hwidDeviceLimit: null | number;
        id: bigint;
        lastTrafficResetAt: Date | null;
        status: string;
        subRevokedAt: Date | null;
        tag: null | string;
        traffic: null | {
            firstConnectedAt: Date | null;
            lastConnectedNode: null | { name: string; uuid: string };
            lifetimeUsedTrafficBytes: bigint;
            onlineAt: Date | null;
            usedTrafficBytes: bigint;
        };
        trafficLimitBytes: bigint;
        trafficLimitStrategy: string;
        username: string;
    }) {
        const onlineAt = user.traffic?.onlineAt ?? null;
        return {
            name: maskName(user.username),
            link: LINKS.user(user.id),
            status: STATUS_NAMES[user.status] ?? user.status,
            expireAt: iso(user.expireAt),
            trafficGb: gb(user.traffic?.usedTrafficBytes),
            trafficLimitGb: num(user.trafficLimitBytes) ? gb(user.trafficLimitBytes) : 'без лимита',
            trafficReset: user.trafficLimitStrategy,
            lifetimeTrafficGb: gb(user.traffic?.lifetimeUsedTrafficBytes),
            onlineNow: onlineAt ? Date.now() - onlineAt.getTime() < 30_000 : false,
            lastOnline: iso(onlineAt),
            lastNode: user.traffic?.lastConnectedNode?.name ?? null,
            firstConnected: iso(user.traffic?.firstConnectedAt),
            tag: user.tag ?? undefined,
            externalSquad: user.externalSquad?.name,
            deviceLimit: user.hwidDeviceLimit ?? undefined,
            subscriptionRevokedAt: iso(user.subRevokedAt) ?? undefined,
            createdAt: iso(user.createdAt),
        };
    }

    public async users(mode: 'search' | 'summary' | 'user', query: null | string) {
        if (mode === 'summary') return this.usersSummary();
        const q = query?.trim() ?? '';
        if (!q) return { error: 'Нужен запрос: имя пользователя, его часть или тег.' };
        const digits = /^\d{5,20}$/.test(q) ? BigInt(q) : null;
        if (mode === 'search') {
            const rows = await this.prisma.users.findMany({
                where: {
                    OR: [
                        { username: { contains: q, mode: 'insensitive' } },
                        { tag: { contains: q, mode: 'insensitive' } },
                        ...(digits ? [{ telegramId: digits }] : []),
                    ],
                },
                select: this.userSelect,
                orderBy: { createdAt: 'desc' },
                take: 20,
            });
            return {
                found: rows.length,
                items: rows.map((row) => this.userRow(row)),
                note: 'имена вида Telegram ID скрыты маской',
            };
        }
        const user = await this.prisma.users.findFirst({
            where: {
                OR: [
                    { username: { equals: q, mode: 'insensitive' } },
                    ...(digits ? [{ id: digits }, { telegramId: digits }] : []),
                ],
            },
            select: {
                ...this.userSelect,
                activeInternalSquads: {
                    select: { internalSquad: { select: { uuid: true, name: true } } },
                },
                hwidUserDevices: {
                    select: { platform: true, osVersion: true, deviceModel: true, createdAt: true },
                },
            },
        });
        if (!user)
            return {
                error: `Пользователь «${maskName(q)}» не найден. Попробуйте поиск по части имени.`,
            };
        const [opens, lastOpen, torrent] = await Promise.all([
            this.prisma.userSubscriptionRequestHistory.count({ where: { userId: user.id } }),
            this.prisma.userSubscriptionRequestHistory.findFirst({
                where: { userId: user.id },
                orderBy: { requestAt: 'desc' },
                select: { requestAt: true },
            }),
            this.prisma.torrentBlockerReports.count({
                where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 30 * DAY_MS) } },
            }),
        ]);
        return {
            ...this.userRow(user),
            internalSquads: user.activeInternalSquads.map((member) => ({
                name: member.internalSquad.name,
                link: LINKS.internalSquad(member.internalSquad.uuid),
            })),
            devices: user.hwidUserDevices.map((device) => ({
                platform: device.platform,
                os: device.osVersion,
                model: device.deviceModel,
                added: iso(device.createdAt),
            })),
            subscriptionOpened: { times: opens, last: iso(lastOpen?.requestAt) },
            torrentReports30days: torrent,
        };
    }

    private async usersSummary() {
        const now = Date.now();
        const [total, byStatus, onlineNow, lastDay, lastWeek, never, expiring3, expiring7, top] =
            await Promise.all([
                this.prisma.users.count(),
                this.prisma.users.groupBy({ by: ['status'], _count: { _all: true } }),
                this.prisma.userTraffic.count({
                    where: { onlineAt: { gte: new Date(now - 30_000) } },
                }),
                this.prisma.userTraffic.count({
                    where: { onlineAt: { gte: new Date(now - DAY_MS) } },
                }),
                this.prisma.userTraffic.count({
                    where: { onlineAt: { gte: new Date(now - 7 * DAY_MS) } },
                }),
                this.prisma.userTraffic.count({ where: { onlineAt: null } }),
                this.prisma.users.count({
                    where: {
                        status: 'ACTIVE',
                        expireAt: { gte: new Date(now), lte: new Date(now + 3 * DAY_MS) },
                    },
                }),
                this.prisma.users.count({
                    where: {
                        status: 'ACTIVE',
                        expireAt: { gte: new Date(now), lte: new Date(now + 7 * DAY_MS) },
                    },
                }),
                this.prisma.userTraffic.findMany({
                    orderBy: { usedTrafficBytes: 'desc' },
                    take: 10,
                    select: {
                        usedTrafficBytes: true,
                        user: { select: { id: true, username: true, status: true } },
                    },
                }),
            ]);
        return {
            total,
            byStatus: Object.fromEntries(
                byStatus.map((row) => [STATUS_NAMES[row.status] ?? row.status, row._count._all]),
            ),
            online: {
                now: onlineNow,
                last24h: lastDay,
                last7days: lastWeek,
                neverConnected: never,
            },
            expiringActive: { in3days: expiring3, in7days: expiring7 },
            topTrafficThisPeriod: top.map((row) => ({
                name: maskName(row.user.username),
                link: LINKS.user(row.user.id),
                status: STATUS_NAMES[row.user.status] ?? row.user.status,
                trafficGb: gb(row.usedTrafficBytes),
            })),
        };
    }

    // ── Конфигурация ──

    public async config(
        section:
            | 'hosts'
            | 'plugins'
            | 'profile'
            | 'profiles'
            | 'snippets'
            | 'squads'
            | 'subscription',
        name: null | string,
    ) {
        switch (section) {
            case 'profiles': {
                const profiles = await this.prisma.configProfiles.findMany({
                    select: {
                        uuid: true,
                        name: true,
                        config: true,
                        nodes: { select: { uuid: true, name: true } },
                        configProfileInbounds: {
                            select: {
                                tag: true,
                                type: true,
                                network: true,
                                security: true,
                                port: true,
                            },
                        },
                    },
                    orderBy: { viewPosition: 'asc' },
                });
                return {
                    items: profiles.map((profile) => ({
                        name: profile.name,
                        link: LINKS.profile(profile.uuid),
                        nodes: profile.nodes.map((node) => node.name),
                        inbounds: profile.configProfileInbounds,
                        snippets: Array.isArray(
                            (profile.config as { snippets?: unknown } | null)?.snippets,
                        )
                            ? (profile.config as { snippets: unknown[] }).snippets
                            : undefined,
                    })),
                };
            }
            case 'profile': {
                const q = name?.trim() ?? '';
                const profile = await this.prisma.configProfiles.findFirst({
                    where: /^[0-9a-f-]{36}$/i.test(q)
                        ? { uuid: q }
                        : { name: { equals: q, mode: 'insensitive' } },
                    select: {
                        uuid: true,
                        name: true,
                        config: true,
                        nodes: { select: { name: true } },
                    },
                });
                if (!profile) {
                    const names = await this.prisma.configProfiles.findMany({
                        select: { name: true },
                    });
                    return {
                        error: `Профиль «${q}» не найден.`,
                        profiles: names.map((item) => item.name),
                    };
                }
                return {
                    name: profile.name,
                    link: LINKS.profile(profile.uuid),
                    nodes: profile.nodes.map((node) => node.name),
                    note: 'ключи, пароли и короткие id Reality скрыты',
                    config: redact(profile.config),
                };
            }
            case 'snippets': {
                const snippets = await this.prisma.configProfileSnippets.findMany({
                    select: { name: true, snippet: true },
                });
                const q = name?.trim().toLowerCase();
                return {
                    items: snippets
                        .filter((item) => !q || item.name.toLowerCase() === q)
                        .map((item) => ({
                            name: item.name,
                            snippet: q ? redact(item.snippet) : undefined,
                        })),
                    note: q ? 'секреты скрыты' : 'чтобы увидеть содержимое, укажите имя сниппета',
                };
            }
            case 'hosts': {
                const [hosts, links, nodes] = await Promise.all([
                    this.prisma.hosts.findMany({
                        select: {
                            uuid: true,
                            remark: true,
                            address: true,
                            port: true,
                            sni: true,
                            securityLayer: true,
                            isDisabled: true,
                            isHidden: true,
                            tags: true,
                            internalSquadsMode: true,
                            serverDescription: true,
                            excludeFromSubscriptionTypes: true,
                            includeInSrrRules: true,
                            configProfileInbounds: { select: { tag: true } },
                        },
                        orderBy: { viewPosition: 'asc' },
                    }),
                    hostsWithNodes(this.prisma).catch(() => []),
                    this.prisma.nodes.findMany({ select: { uuid: true, name: true } }),
                ]);
                const nodeName = new Map(nodes.map((node) => [node.uuid, node.name]));
                const nodesOf = new Map(links.map((host) => [host.uuid, host.nodeUuids]));
                const q = name?.trim().toLowerCase();
                const items = hosts
                    .filter(
                        (host) =>
                            !q ||
                            host.remark.toLowerCase().includes(q) ||
                            host.address.toLowerCase().includes(q) ||
                            (host.sni ?? '').toLowerCase().includes(q),
                    )
                    .map((host) => ({
                        remark: host.remark,
                        link: LINKS.host(host.uuid),
                        address: host.address,
                        port: host.port,
                        sni: host.sni,
                        security: host.securityLayer,
                        inbound: host.configProfileInbounds?.tag ?? null,
                        nodes: (nodesOf.get(host.uuid) ?? []).map(
                            (uuid) => nodeName.get(uuid) ?? uuid,
                        ),
                        disabled: host.isDisabled || undefined,
                        hidden: host.isHidden || undefined,
                        tags: host.tags.length ? host.tags : undefined,
                        // Только для этих правил ответа подписки (пусто — для всех) и без каких типов подписки.
                        onlyForResponseRules: host.includeInSrrRules.length
                            ? host.includeInSrrRules
                            : undefined,
                        notInSubscriptionTypes: host.excludeFromSubscriptionTypes.length
                            ? host.excludeFromSubscriptionTypes
                            : undefined,
                        squadsMode: host.internalSquadsMode,
                        description: note(host.serverDescription, 60) ?? undefined,
                    }));
                return {
                    total: hosts.length,
                    shown: Math.min(items.length, 150),
                    items: items.slice(0, 150),
                };
            }
            case 'squads': {
                const [internal, external] = await Promise.all([
                    this.prisma.internalSquads.findMany({
                        select: {
                            uuid: true,
                            name: true,
                            _count: { select: { internalSquadMembers: true } },
                            internalSquadInbounds: {
                                select: { inbound: { select: { tag: true } } },
                            },
                        },
                        orderBy: { viewPosition: 'asc' },
                    }),
                    this.prisma.externalSquads.findMany({
                        select: { uuid: true, name: true, _count: { select: { users: true } } },
                    }),
                ]);
                return {
                    internal: internal.map((squad) => ({
                        name: squad.name,
                        link: LINKS.internalSquad(squad.uuid),
                        users: squad._count.internalSquadMembers,
                        inbounds: squad.internalSquadInbounds.map((item) => item.inbound.tag),
                    })),
                    external: external.map((squad) => ({
                        name: squad.name,
                        link: LINKS.externalSquad(squad.uuid),
                        users: squad._count.users,
                    })),
                };
            }
            case 'subscription': {
                const [settings, templates, pages] = await Promise.all([
                    this.prisma.subscriptionSettings.findFirst(),
                    this.prisma.subscriptionTemplate.findMany({
                        select: { name: true, templateType: true },
                    }),
                    this.prisma.subscriptionPageConfig.findMany({ select: { name: true } }),
                ]);
                const headers = (settings?.customResponseHeaders ?? null) as null | Record<
                    string,
                    unknown
                >;
                const rules = (settings?.responseRules ?? null) as null | { rules?: unknown[] };
                return {
                    settings: settings
                        ? {
                              serveJsonAtBaseSubscription: settings.serveJsonAtBaseSubscription,
                              showCustomRemarks: settings.isShowCustomRemarks,
                              customRemarks: settings.customRemarks,
                              randomizeHosts: settings.randomizeHosts,
                              customResponseHeaders: headers ? Object.keys(headers) : [],
                              responseRules: Array.isArray(rules?.rules) ? rules.rules.length : 0,
                              hwid: settings.hwidSettings,
                          }
                        : null,
                    templates: templates.map((item) => ({
                        name: item.name,
                        type: item.templateType,
                    })),
                    subscriptionPages: pages.map((item) => item.name),
                };
            }
            case 'plugins': {
                const plugins = await this.prisma.nodePlugin.findMany({
                    select: {
                        name: true,
                        tags: true,
                        pluginConfig: true,
                        nodes: { select: { name: true } },
                    },
                });
                return {
                    items: plugins.map((plugin) => ({
                        name: plugin.name,
                        nodes: plugin.nodes.map((node) => node.name),
                        config: redact(plugin.pluginConfig),
                    })),
                };
            }
        }
    }

    // ── Интеграции ──

    public async integrationsOf(section: 'bs' | 'dns' | 'domains' | 'dpi' | 'status') {
        switch (section) {
            case 'status':
                return {
                    items: (await this.integrations.list()).map((item) => ({
                        name: INTEGRATION_NAMES[item.provider] ?? item.provider,
                        connected: item.connected,
                        balance: item.balance,
                        zones: item.domains.length || undefined,
                        checkedAt: item.checkedAt,
                    })),
                };
            case 'dns': {
                const [overview, history, nodes] = await Promise.all([
                    this.dns.overview(),
                    this.dns.history(15).catch(() => []),
                    this.prisma.nodes.findMany({ select: { uuid: true, name: true } }),
                ]);
                const auto = new Set(overview.settings.automaticRecords);
                return {
                    link: LINKS.dns(),
                    checkedAt: overview.checkedAt,
                    errors: overview.errors,
                    domains: overview.domains.map((domain) => ({
                        name: domain.name,
                        provider: domain.provider,
                    })),
                    records: overview.records.slice(0, 150).map((record) => ({
                        name: record.name,
                        type: record.type,
                        content: record.content,
                        nodes: record.nodes.map((node) => node.name),
                        ownAddress: record.custom || undefined,
                        autoReplace: auto.has(record.id) || undefined,
                    })),
                    recentChanges: history.map((change) => ({
                        at: iso(change.createdAt),
                        domain: change.domain,
                        type: change.recordType,
                        from: change.fromAddress,
                        to: change.toAddress,
                        how: change.source,
                        status: change.status,
                        node: change.nodeName,
                        error: change.error ?? undefined,
                    })),
                    note: nodes.length ? undefined : 'нод нет',
                };
            }
            case 'domains': {
                const overview = await this.domains.overview();
                return {
                    checkedAt: overview.checkedAt,
                    intervalHours: overview.intervalHours,
                    items: overview.items.map((item) => {
                        const main = item.main === 'server' ? item.server : item.front;
                        return {
                            name: item.port === 443 ? item.name : `${item.name}:${item.port}`,
                            link: LINKS.domain(item.uuid),
                            tone: item.tone,
                            certificateDays: main?.days ?? null,
                            problem: main?.problem ?? null,
                            issuer: main?.cert?.issuer ?? null,
                            behindCloudflare: item.front?.cloudflare || undefined,
                            serverCertificate: item.server
                                ? { days: item.server.days, problem: item.server.problem }
                                : undefined,
                            zone: item.zone,
                            usedBy: item.uses.map((use) => use.label),
                        };
                    }),
                    zones: overview.zones.map((zone) => ({
                        zone: zone.zone,
                        days: zone.days,
                        tone: zone.tone,
                        registrar: zone.registrar,
                        source: zone.source,
                        inBilling: zone.billing ? zone.billing.title : undefined,
                    })),
                };
            }
            case 'dpi': {
                const [status, checks, schedule] = await Promise.all([
                    this.integrations.status('dpi'),
                    this.prisma.waveDpiCheck.findMany({
                        orderBy: { createdAt: 'desc' },
                        take: 15,
                        select: {
                            nodeName: true,
                            nodeUuid: true,
                            mode: true,
                            location: true,
                            source: true,
                            status: true,
                            success: true,
                            total: true,
                            unknown: true,
                            cost: true,
                            createdAt: true,
                        },
                    }),
                    this.setting<Record<string, unknown>>('dpi.schedule'),
                ]);
                const { account: _account, ...plan } = schedule ?? {};
                return {
                    link: LINKS.dpi(),
                    connected: status.connected,
                    balanceUsd: status.balance,
                    schedule: schedule ? plan : null,
                    checks: checks.map((check) => ({
                        node: check.nodeName,
                        nodeLink: check.nodeUuid ? LINKS.node(check.nodeUuid) : null,
                        mode: check.mode === 'vpn' ? 'по ключу VPN' : 'по IP',
                        where: check.location,
                        launchedBy: check.source,
                        verdict: dpiVerdict(check).text,
                        costUsd: check.cost,
                        at: iso(check.createdAt),
                    })),
                };
            }
            case 'bs': {
                const [status, runs, points] = await Promise.all([
                    this.integrations.status('bschecker'),
                    this.prisma.waveBsRun.findMany({
                        where: { status: { not: 'ready' } },
                        orderBy: { createdAt: 'desc' },
                        take: 15,
                        select: {
                            nodeName: true,
                            target: true,
                            sniHost: true,
                            status: true,
                            rows: true,
                            cost: true,
                            createdAt: true,
                        },
                    }),
                    this.bsPoints.points().catch(() => null),
                ]);
                return {
                    link: LINKS.bs(),
                    connected: status.connected,
                    balanceCredits: status.balance,
                    runs: runs.map((run) => ({
                        node: run.nodeName,
                        target: run.target,
                        sni: run.sniHost,
                        status: run.status,
                        verdict: bsVerdict((Array.isArray(run.rows) ? run.rows : []) as never).text,
                        costCredits: run.cost,
                        at: iso(run.createdAt),
                    })),
                    rentals: points?.rentals?.map((rental: Record<string, unknown>) => ({
                        label: rental.label,
                        endpoint: rental.endpoint,
                        status: rental.status,
                        expiresAt: rental.expires_at,
                        targets: Array.isArray(rental.targets)
                            ? (rental.targets as Record<string, unknown>[]).map((target) => ({
                                  host: target.host,
                                  port: target.port,
                                  backup: target.backup || undefined,
                                  node: (target.node as { name?: string } | null)?.name ?? null,
                              }))
                            : [],
                        health: rental.health,
                    })),
                    entryPoints: points?.ws?.map((point: Record<string, unknown>) => ({
                        name: point.name ?? point.label,
                        address: point.address,
                        state: point.state,
                        expiresAt: point.expires_at,
                        exits: Array.isArray(point.exits)
                            ? (point.exits as Record<string, unknown>[]).map((exit) => ({
                                  host: exit.host,
                                  port: exit.port,
                                  state: exit.state,
                                  backup: exit.backup || undefined,
                                  node: (exit.node as { name?: string } | null)?.name ?? null,
                              }))
                            : [],
                    })),
                    pointsError: points
                        ? undefined
                        : 'BS Checker не ответил — точки входа не прочитаны',
                };
            }
        }
    }

    // ── Оплаты ──

    public async billingOf() {
        const tz = (await this.monitor.get().catch(() => null))?.timeZone ?? 'UTC';
        const [list, forecast, providers] = await Promise.all([
            this.billing.list(false),
            this.billing.forecast(tz).catch(() => null),
            this.billing.providers().catch(() => ({ items: [] })),
        ]);
        return {
            items: list.items.map((item) => ({
                title: item.title,
                link: LINKS.billing(item.id),
                kind: KIND_NAMES[item.kind] ?? item.kind,
                provider: item.provider?.name ?? null,
                nodes: item.nodes.map((node) => node.name),
                domain: item.domain ?? undefined,
                amount: money(item.amountMinor, item.currency),
                period:
                    item.periodUnit === 'once'
                        ? 'разово'
                        : `${item.periodCount} ${item.periodUnit}`,
                paidUntil: item.paidUntil,
                state: DUE_NAMES[item.dueState] ?? item.dueState,
                autoCharge: item.autoCharge || undefined,
                note: note(item.note) ?? undefined,
            })),
            forecast: forecast
                ? {
                      next7days: {
                          rub: round(Number(forecast.next7.rubMinor) / 100, 0),
                          payments: forecast.next7.count,
                      },
                      next30days: {
                          rub: round(Number(forecast.next30.rubMinor) / 100, 0),
                          payments: forecast.next30.count,
                      },
                      perYearRub: round(Number(forecast.perYearRubMinor) / 100, 0),
                  }
                : null,
            providers: providers.items.map((provider: Record<string, unknown>) => ({
                name: provider.name,
                nodes: Array.isArray(provider.nodes)
                    ? (provider.nodes as { name: string }[]).map((node) => node.name)
                    : [],
                activeItems: provider.items,
            })),
        };
    }

    /** Для сводки: что скоро платить. */
    public async paymentsSoon() {
        const list = await this.billing.list(false);
        return list.items
            .filter((item) => ['overdue', 'today', 'soon'].includes(item.dueState))
            .map((item) => ({
                title: item.title,
                link: LINKS.billing(item.id),
                state: DUE_NAMES[item.dueState] ?? item.dueState,
                paidUntil: item.paidUntil,
                amount: money(item.amountMinor, item.currency),
                autoCharge: item.autoCharge || undefined,
            }));
    }

    /** Для сводки: домены и сертификаты, которые требуют внимания. */
    public async domainsAttention() {
        const overview = await this.domains.overview();
        return {
            certificates: overview.items
                .filter((item) => item.tone !== 'ok')
                .map((item) => {
                    const main = item.main === 'server' ? item.server : item.front;
                    return {
                        name: item.name,
                        link: LINKS.domain(item.uuid),
                        tone: item.tone,
                        days: main?.days ?? null,
                        problem: main?.problem ?? null,
                    };
                }),
            domains: overview.zones
                .filter((zone) => zone.tone !== 'ok' && zone.days !== null)
                .map((zone) => ({ zone: zone.zone, days: zone.days, tone: zone.tone })),
        };
    }

    // ── Панель ──

    public async panel(
        section: 'audit' | 'backups' | 'settings' | 'sites',
        query: null | string,
        period: string,
    ) {
        switch (section) {
            case 'settings': {
                const [monitor, env, remna, sites] = await Promise.all([
                    this.monitor.get(),
                    this.env.list(),
                    this.prisma.remnawaveSettings.findFirst({
                        select: {
                            passwordSettings: true,
                            passkeySettings: true,
                            oauth2Settings: true,
                            brandingSettings: true,
                        },
                    }),
                    this.setting<unknown>('sites.custom'),
                ]);
                const value = (key: string) =>
                    (env as Record<string, { hasValue: boolean; value: null | string }>)[key];
                let eventsOff: string[] = [];
                try {
                    const events = JSON.parse(
                        value('WAVE_NOTIFICATIONS_EVENTS')?.value ?? '{}',
                    ) as Record<string, boolean>;
                    eventsOff = Object.entries(events)
                        .filter(([, on]) => on === false)
                        .map(([key]) => key);
                } catch {
                    eventsOff = [];
                }
                const oauth = (remna?.oauth2Settings ?? {}) as { telegram?: { enabled?: boolean } };
                return {
                    link: LINKS.settings(),
                    language: waveLanguage(),
                    monitoring: monitor,
                    telegram: {
                        notificationsOn:
                            value('IS_TELEGRAM_NOTIFICATIONS_ENABLED')?.value === 'true',
                        botConfigured: !!value('TELEGRAM_BOT_TOKEN')?.hasValue,
                        eventsTurnedOff: eventsOff,
                    },
                    webhookOn: value('WEBHOOK_ENABLED')?.value === 'true',
                    login: {
                        password:
                            (remna?.passwordSettings as { enabled?: boolean } | null)?.enabled ??
                            null,
                        passkeys:
                            (remna?.passkeySettings as { enabled?: boolean } | null)?.enabled ??
                            null,
                        telegram: oauth.telegram?.enabled ?? null,
                    },
                    panelTitle:
                        (remna?.brandingSettings as { title?: string } | null)?.title ?? null,
                    customSites: storedSites(sites).map((site) => site.name),
                };
            }
            case 'backups': {
                const [list, settings, next] = await Promise.all([
                    this.backups.list(),
                    this.backups.getSettings(),
                    this.backups.nextRunAt().catch(() => null),
                ]);
                const { password, ...schedule } = settings as typeof settings & {
                    password?: unknown;
                };
                return {
                    link: LINKS.settings('backups'),
                    schedule: { ...schedule, hasPassword: !!password },
                    nextRunAt: next,
                    total: list.length,
                    latest: list.slice(0, 10).map((item) => ({
                        at: item.createdAt,
                        kind: item.kind,
                        sizeMb: round(item.size / 1024 / 1024, 1),
                        encrypted: item.encrypted,
                        verified: item.verified,
                        telegram: item.telegram
                            ? item.telegram.error
                                ? `не отправилась: ${item.telegram.error}`
                                : 'отправлена в Telegram'
                            : undefined,
                    })),
                };
            }
            case 'audit': {
                const days =
                    period === '90d' ? 90 : period === '30d' ? 30 : period === '7d' ? 7 : 1;
                const q = query?.trim();
                const rows = await this.prisma.waveAuditLog.findMany({
                    where: {
                        createdAt: { gte: new Date(Date.now() - days * DAY_MS) },
                        ...(q
                            ? {
                                  OR: [
                                      { action: { contains: q, mode: 'insensitive' } },
                                      { target: { contains: q, mode: 'insensitive' } },
                                      { actorName: { contains: q, mode: 'insensitive' } },
                                  ],
                              }
                            : {}),
                    },
                    orderBy: { createdAt: 'desc' },
                    take: 60,
                    select: {
                        createdAt: true,
                        actorType: true,
                        actorName: true,
                        action: true,
                        target: true,
                        status: true,
                    },
                });
                return {
                    link: LINKS.logs(),
                    period: `${days} дн.`,
                    items: rows.map((row) => ({
                        at: iso(row.createdAt),
                        who: row.actorType === 'system' ? 'панель сама' : row.actorName,
                        action: row.action,
                        target: row.target,
                        result: row.status >= 400 ? `ошибка ${row.status}` : 'ok',
                    })),
                };
            }
            case 'sites': {
                const sites = storedSites(await this.setting<unknown>('sites.custom'));
                return { items: sites.map((site) => ({ name: site.name, url: site.url })) };
            }
        }
    }

    /** Для сводки: последняя копия и следующая по расписанию. */
    public async backupsBrief() {
        const [list, settings, next] = await Promise.all([
            this.backups.list(),
            this.backups.getSettings(),
            this.backups.nextRunAt().catch(() => null),
        ]);
        const last = list[0];
        return {
            scheduleOn: settings.enabled,
            nextRunAt: next,
            last: last ? { at: last.createdAt, verified: last.verified, kind: last.kind } : null,
        };
    }

    public async integrationsBrief() {
        return (await this.integrations.list())
            .filter((item) => item.connected)
            .map((item) => ({
                name: INTEGRATION_NAMES[item.provider] ?? item.provider,
                balance: item.balance,
            }));
    }
}
