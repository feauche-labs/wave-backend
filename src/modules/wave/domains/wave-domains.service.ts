import { Prisma, WaveDomain, WaveDomainZone } from '@prisma/client';
import { isIP } from 'node:net';

import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveDnsService } from '../integrations/wave-dns.service';
import { tl } from '../wave-language';
import {
    IWaveRegistration,
    TWaveZoneSource,
    WaveDomainsCheckService,
} from './wave-domains-check.service';
import {
    certProblem,
    certState,
    DAY_MS,
    daysLeft,
    dayTone,
    DOMAINS_LIMIT,
    frontSkipped,
    hostCandidates,
    hostOf,
    hostUses,
    isCloudflare,
    isHostName,
    IWaveCertCheck,
    IWaveCertState,
    IWaveDomainUse,
    IWaveHostRow,
    parseDomain,
    parseDomainList,
    sortDays,
    toneRank,
    TWaveCheckKind,
    TWaveDomainSource,
    TWaveDomainTone,
    TWaveNameError,
    worstTone,
    zoneOf,
} from './wave-domains.logic';

/** Сколько проверок разом (каждая — до 10 секунд). */
const PARALLEL = 4;
const HISTORY_LIMIT = 60;
export const DOMAINS_INTERVAL_HOURS = 6;

export type IWaveCertView = IWaveCertCheck & IWaveCertState;

export interface IWaveDomainView {
    checkedAt: null | string;
    createdAt: string;
    failStreak: number;
    front: IWaveCertView | null;
    /** У имени нет адреса в DNS, а адрес сервера задан — проверяем только сервер. */
    frontSkipped: boolean;
    /** Какой сертификат показывать в таблице: тот, что ближе к беде. */
    main: null | TWaveCheckKind;
    name: string;
    /** Домен за Cloudflare, а сертификат на сервере посмотреть негде — нет адреса сервера. */
    needsServer: boolean;
    port: number;
    server: IWaveCertView | null;
    serverAddress: null | string;
    sortDays: number;
    source: string;
    tone: TWaveDomainTone;
    uses: IWaveDomainUse[];
    uuid: string;
    zone: string;
}

export interface IWaveDomainZoneView {
    billing: null | {
        amountMinor: number;
        currency: string;
        id: string;
        paidUntil: string;
        title: string;
    };
    checkedAt: null | string;
    days: null | number;
    expiresAt: null | string;
    /** Дата — из «Оплат»: реестр срок не показывает. */
    fromBilling: boolean;
    registrar: null | string;
    source: TWaveZoneSource;
    tone: TWaveDomainTone;
    zone: string;
}

export interface IWaveDomainsOverview {
    checkedAt: null | string;
    intervalHours: number;
    items: IWaveDomainView[];
    limit: number;
    zones: IWaveDomainZoneView[];
}

export interface IWaveDomainCandidate {
    added: boolean;
    /** Подпись: имя хоста, тип записи, название оплаты; у панели и подписки — пусто. */
    label: string;
    name: string;
    port: number;
    /** Свой сайт маскировки хоста на Reality: сертификат настоящий, его стоит проверять. */
    reality?: boolean;
    serverAddress: null | string;
    source: TWaveDomainSource;
}

export interface IWaveDomainCandidateGroup {
    items: IWaveDomainCandidate[];
    kind: 'billing' | 'dns' | 'hosts' | 'panel';
    provider?: string;
    /**
     * Не предлагаем: у «Хостов» — хосты на Reality (по их адресам своего сертификата нет), у записей DNS — имена,
     * которые ведут на такие адреса.
     */
    skipped?: string[];
    zone?: string;
}

export interface IWaveDomainEventView {
    at: string;
    data: Record<string, unknown>;
    kind: string;
    zone: null | string;
}

type TAddItem = { name: string; port?: number; serverAddress?: null | string; source?: string };

const SOURCES: TWaveDomainSource[] = ['billing', 'dns', 'host', 'manual', 'panel', 'sub'];

const json = (value: unknown) => value as Prisma.InputJsonValue;

/** Адрес сервера: IP или имя; пусто — null; мусор — ошибка. */
function serverAddressOf(value: null | string | undefined): null | string {
    const text = (value ?? '').trim().toLowerCase();
    if (!text) return null;
    if (isIP(text)) return text;
    if (isHostName(text)) return text;
    throw new BadRequestException(
        tl(
            'The server address must be an IP or a host name.',
            'Адрес сервера — IP или имя сервера.',
        ),
    );
}

/** Задачи по PARALLEL разом. */
async function pool<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await task(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
}

/**
 * Wave: «Интеграции → Домены» — свои домены, сроки их сертификатов и регистрации. Проверка сертификата: что видят
 * посетители (адрес из DNS) и, если домен за Cloudflare или задан адрес сервера, — сертификат на самом сервере.
 * Срок регистрации — одна запись на зону. История — wave_domain_events.
 */
@Injectable()
export class WaveDomainsService {
    private readonly logger = new Logger(WaveDomainsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly checker: WaveDomainsCheckService,
        private readonly dns: WaveDnsService,
    ) {}

    // ── Чтение ──────────────────────────────────────────────────────────────────────

    public async overview(): Promise<IWaveDomainsOverview> {
        const now = Date.now();
        const [rows, hosts] = await Promise.all([
            this.prisma.waveDomain.findMany({ orderBy: { name: 'asc' } }),
            this.hosts(),
        ]);
        const zoneNames = [...new Set(rows.map((row) => row.zone))];
        const [zoneRows, billing] = await Promise.all([
            this.prisma.waveDomainZone.findMany({ where: { zone: { in: zoneNames } } }),
            this.billingDomains(),
        ]);
        const zones = zoneNames.map((zone) =>
            this.zoneView(
                zone,
                zoneRows.find((row) => row.zone === zone) ?? null,
                billing.get(zone) ?? null,
                now,
            ),
        );
        const panel = hostOf(process.env.FRONT_END_DOMAIN);
        const panelAlt = hostOf(process.env.PANEL_DOMAIN);
        const sub = hostOf(process.env.SUB_PUBLIC_DOMAIN);
        const items = rows.map((row) => {
            const uses: IWaveDomainUse[] = [];
            if (row.name === panel || row.name === panelAlt)
                uses.push({ kind: 'panel', label: '' });
            if (row.name === sub) uses.push({ kind: 'sub', label: '' });
            uses.push(...hostUses(hosts, row.name));
            return this.itemView(
                row,
                zones.find((zone) => zone.zone === row.zone) ?? null,
                uses,
                now,
            );
        });
        items.sort(
            (a, b) =>
                toneRank(a.tone) - toneRank(b.tone) ||
                a.sortDays - b.sortDays ||
                a.name.localeCompare(b.name) ||
                a.port - b.port,
        );
        const checked = rows
            .map((row) => row.checkedAt?.getTime() ?? 0)
            .filter(Boolean)
            .sort((a, b) => b - a)[0];
        return {
            items,
            zones,
            checkedAt: checked ? new Date(checked).toISOString() : null,
            intervalHours: DOMAINS_INTERVAL_HOURS,
            limit: DOMAINS_LIMIT,
        };
    }

    /** Домены, которые панель уже знает: адрес панели и подписки, TLS-хосты, записи DNS-аккаунтов, «Оплаты». */
    public async candidates(): Promise<IWaveDomainCandidateGroup[]> {
        const existing = new Set(
            (await this.prisma.waveDomain.findMany({ select: { name: true, port: true } })).map(
                (row) => `${row.name}:${row.port}`,
            ),
        );
        const groups: IWaveDomainCandidateGroup[] = [];
        const seen = new Set<string>();
        const push = (
            group: IWaveDomainCandidateGroup,
            item: Omit<IWaveDomainCandidate, 'added'>,
        ) => {
            const key = `${item.name}:${item.port}`;
            if (group.items.some((row) => `${row.name}:${row.port}` === key)) return;
            group.items.push({ ...item, added: existing.has(key) || seen.has(key) });
        };

        const panel: IWaveDomainCandidateGroup = { kind: 'panel', items: [] };
        for (const [value, source] of [
            [process.env.FRONT_END_DOMAIN, 'panel'],
            [process.env.PANEL_DOMAIN, 'panel'],
            [process.env.SUB_PUBLIC_DOMAIN, 'sub'],
        ] as const) {
            const name = hostOf(value);
            if (name) push(panel, { name, port: 443, serverAddress: null, source, label: '' });
        }
        if (panel.items.length) groups.push(panel);
        for (const item of panel.items) seen.add(`${item.name}:${item.port}`);

        const known = await this.knownZones();
        const own = (name: string) =>
            known.some((zone) => name === zone || name.endsWith(`.${zone}`));
        const found = hostCandidates(await this.hosts(), own);
        const realityAddresses = new Set(found.realityAddresses);
        const hosts: IWaveDomainCandidateGroup = {
            kind: 'hosts',
            items: [],
            skipped: found.skipped,
        };
        for (const item of found.items) push(hosts, { ...item, source: 'host' });
        if (hosts.items.length || hosts.skipped?.length) groups.push(hosts);

        try {
            if (await this.dns.anyConnected()) {
                const data = await this.dns.overview();
                for (const domain of data.domains) {
                    const group: IWaveDomainCandidateGroup = {
                        kind: 'dns',
                        provider: domain.provider,
                        zone: domain.name,
                        items: [],
                        skipped: [],
                    };
                    for (const record of data.records) {
                        if (record.zone !== domain.name || record.provider !== domain.provider)
                            continue;
                        if (!['A', 'AAAA', 'CNAME'].includes(record.type)) continue;
                        const parsed = parseDomain(record.name);
                        if ('error' in parsed) continue;
                        if (realityAddresses.has(parsed.name)) {
                            if (!group.skipped?.includes(parsed.name))
                                group.skipped?.push(parsed.name);
                            continue;
                        }
                        push(group, {
                            name: parsed.name,
                            port: 443,
                            serverAddress: null,
                            source: 'dns',
                            label: record.type,
                        });
                    }
                    if (group.items.length || group.skipped?.length) groups.push(group);
                }
            }
        } catch (error) {
            this.logger.warn(`Domains: DNS records: ${message(error)}`);
        }

        const billing: IWaveDomainCandidateGroup = { kind: 'billing', items: [] };
        const items = await this.prisma.waveBillingItem.findMany({
            where: { archivedAt: null, kind: { in: ['domain', 'cert'] }, domain: { not: null } },
            select: { title: true, domain: true },
        });
        for (const item of items) {
            const parsed = parseDomain(item.domain ?? '');
            if ('error' in parsed) continue;
            push(billing, { ...parsed, serverAddress: null, source: 'billing', label: item.title });
        }
        if (billing.items.length) groups.push(billing);
        return groups;
    }

    /** История домена и его зоны — новые сверху. */
    public async history(uuid: string): Promise<IWaveDomainEventView[]> {
        const row = await this.prisma.waveDomain.findUnique({ where: { uuid } });
        if (!row) throw new NotFoundException(notFoundText());
        const events = await this.prisma.waveDomainEvent.findMany({
            where: { OR: [{ domainUuid: uuid }, { domainUuid: null, zone: row.zone }] },
            orderBy: { createdAt: 'desc' },
            take: HISTORY_LIMIT,
        });
        return events.map((event) => ({
            at: event.createdAt.toISOString(),
            kind: event.kind,
            zone: event.zone,
            data: (event.data ?? {}) as Record<string, unknown>,
        }));
    }

    // ── Изменения ───────────────────────────────────────────────────────────────────

    /**
     * Добавить: текст списком («домен» или «домен:порт» по строкам) или выбранное в «Найти в панели». Повторы
     * пропускаются; новые сразу проверяются.
     */
    public async add(body: { items?: TAddItem[]; text?: string }): Promise<{
        added: number;
        invalid: { reason: TWaveNameError; value: string }[];
        name: string;
        skipped: number;
    }> {
        const list = parseDomainList(body.text ?? '');
        const wanted: {
            name: string;
            port: number;
            serverAddress: null | string;
            source: TWaveDomainSource;
        }[] = list.valid.map((item) => ({ ...item, serverAddress: null, source: 'manual' }));
        for (const item of body.items ?? []) {
            const parsed = parseDomain(item.name);
            if ('error' in parsed) {
                list.invalid.push({ value: String(item.name).slice(0, 120), reason: parsed.error });
                continue;
            }
            wanted.push({
                name: parsed.name,
                port: item.port ?? parsed.port,
                serverAddress: serverAddressOf(item.serverAddress),
                source: SOURCES.includes(item.source as TWaveDomainSource)
                    ? (item.source as TWaveDomainSource)
                    : 'manual',
            });
        }
        const existing = await this.prisma.waveDomain.findMany({
            select: { name: true, port: true },
        });
        const taken = new Set(existing.map((row) => `${row.name}:${row.port}`));
        const fresh = wanted.filter((item) => {
            const key = `${item.name}:${item.port}`;
            if (taken.has(key)) return false;
            taken.add(key);
            return true;
        });
        if (existing.length + fresh.length > DOMAINS_LIMIT)
            throw new BadRequestException(
                tl(
                    `Up to ${DOMAINS_LIMIT} domains. Remove the ones you no longer need.`,
                    `Не больше ${DOMAINS_LIMIT} доменов. Удалите ненужные.`,
                ),
            );
        if (fresh.length) {
            const known = await this.knownZones();
            await this.prisma.waveDomain.createMany({
                data: fresh.map((item) => ({ ...item, zone: zoneOf(item.name, known) })),
                skipDuplicates: true,
            });
            const rows = await this.prisma.waveDomain.findMany({
                where: { OR: fresh.map((item) => ({ name: item.name, port: item.port })) },
            });
            await this.prisma.waveDomainEvent.createMany({
                data: rows.map((row) => ({
                    domainUuid: row.uuid,
                    zone: row.zone,
                    kind: 'added',
                    data: { source: row.source },
                })),
            });
            await this.checkRows(rows, true);
        }
        const names = fresh.map((item) =>
            item.port === 443 ? item.name : `${item.name}:${item.port}`,
        );
        return {
            added: fresh.length,
            skipped: wanted.length - fresh.length,
            invalid: list.invalid,
            // Для журнала действий — что добавили.
            name:
                names.length > 3
                    ? `${names.slice(0, 3).join(', ')} +${names.length - 3}`
                    : names.join(', '),
        };
    }

    /** «Как проверять»: порт и адрес сервера. После правки — сразу проверка. */
    public async update(
        uuid: string,
        body: { port?: number; serverAddress?: null | string },
    ): Promise<IWaveDomainView> {
        const row = await this.prisma.waveDomain.findUnique({ where: { uuid } });
        if (!row) throw new NotFoundException(notFoundText());
        const port = body.port ?? row.port;
        const serverAddress =
            body.serverAddress === undefined
                ? row.serverAddress
                : serverAddressOf(body.serverAddress);
        if (port !== row.port) {
            const twin = await this.prisma.waveDomain.findUnique({
                where: { name_port: { name: row.name, port } },
            });
            if (twin)
                throw new BadRequestException(
                    tl(
                        'This domain with this port is already in the list.',
                        'Этот домен с таким портом уже есть в списке.',
                    ),
                );
        }
        const updated = await this.prisma.waveDomain.update({
            where: { uuid },
            // Порт или сервер другие — прежние итоги и сообщения к ним не относятся.
            data:
                port !== row.port || serverAddress !== row.serverAddress
                    ? {
                          port,
                          serverAddress,
                          front: Prisma.DbNull,
                          server: Prisma.DbNull,
                          checkedAt: null,
                          failStreak: 0,
                          notified: {},
                      }
                    : {},
        });
        await this.checkRows([updated], false);
        const view = (await this.overview()).items.find((item) => item.uuid === uuid);
        if (!view) throw new NotFoundException(notFoundText());
        return view;
    }

    public async remove(uuid: string): Promise<void> {
        const row = await this.prisma.waveDomain.findUnique({ where: { uuid } });
        if (!row) throw new NotFoundException(notFoundText());
        await this.prisma.$transaction([
            this.prisma.waveDomainEvent.deleteMany({ where: { domainUuid: uuid } }),
            this.prisma.waveDomain.delete({ where: { uuid } }),
        ]);
    }

    /** «Проверить сейчас» и «Проверить все»: сертификаты и срок регистрации их зон. */
    public async check(uuids?: string[]): Promise<IWaveDomainsOverview> {
        const rows = await this.prisma.waveDomain.findMany(
            uuids?.length ? { where: { uuid: { in: uuids } } } : undefined,
        );
        await this.checkRows(rows, true);
        return this.overview();
    }

    // ── Проверки (и для планировщика) ────────────────────────────────────────────────

    /** Проверить домены (по PARALLEL разом); withZones — и срок регистрации их зон. */
    public async checkRows(rows: WaveDomain[], withZones: boolean): Promise<void> {
        // Сертификаты и сроки — разом: ждать дольше самого долгого не приходится.
        await Promise.all([
            pool(rows, async (row) => {
                try {
                    await this.checkOne(row);
                } catch (error) {
                    this.logger.warn(`Domains: ${row.name}: ${message(error)}`);
                }
            }),
            withZones
                ? pool([...new Set(rows.map((row) => row.zone))], async (zone) => {
                      try {
                          await this.refreshZone(zone);
                      } catch (error) {
                          this.logger.warn(`Domains: zone ${zone}: ${message(error)}`);
                      }
                  })
                : Promise.resolve(),
        ]);
    }

    /** Срок регистрации зоны; реестр не ответил — прежняя дата остаётся, повтор через час. */
    public async refreshZone(zone: string): Promise<void> {
        const previous = await this.prisma.waveDomainZone.findUnique({ where: { zone } });
        const result: IWaveRegistration = await this.checker.registration(zone);
        const keep = result.source === 'error' && previous?.expiresAt;
        const expiresAt = keep
            ? previous.expiresAt
            : result.expiresAt
              ? new Date(result.expiresAt)
              : null;
        if (
            previous?.expiresAt &&
            expiresAt &&
            result.source !== 'error' &&
            expiresAt.getTime() > previous.expiresAt.getTime() + DAY_MS
        )
            await this.prisma.waveDomainEvent.create({
                data: {
                    zone,
                    kind: 'zone_renewed',
                    data: {
                        from: previous.expiresAt.toISOString(),
                        to: expiresAt.toISOString(),
                    },
                },
            });
        const data = {
            expiresAt,
            registrar: keep ? previous.registrar : result.registrar,
            source: result.source,
            checkedAt: new Date(),
        };
        await this.prisma.waveDomainZone.upsert({
            where: { zone },
            create: { zone, ...data },
            update: data,
        });
    }

    private async checkOne(row: WaveDomain): Promise<void> {
        const front = await this.checker.front(row.name, row.port);
        const target =
            row.serverAddress ?? (front.cloudflare ? await this.originOf(row.name) : null);
        const server = target ? await this.checker.server(target, row.port, row.name) : null;
        const now = Date.now();
        const events: { data: Record<string, unknown>; kind: string }[] = [];
        let failing = false;
        for (const [kind, before, after] of [
            ['front', row.front, front],
            ['server', row.server, server],
        ] as [TWaveCheckKind, unknown, IWaveCertCheck | null][]) {
            if (!after) continue;
            const previous = (before ?? null) as IWaveCertCheck | null;
            if (kind === 'front' && frontSkipped(after, server)) continue;
            const problem = certProblem(after, kind, now);
            const was =
                previous && !(kind === 'front' && frontSkipped(previous, server))
                    ? certProblem(previous, kind, Date.parse(previous.at))
                    : null;
            if (problem) failing = true;
            if (
                previous?.cert &&
                after.cert &&
                previous.cert.fingerprint !== after.cert.fingerprint &&
                Date.parse(after.cert.notAfter) > Date.parse(previous.cert.notAfter)
            )
                events.push({
                    kind: 'renewed',
                    data: {
                        which: kind,
                        from: previous.cert.notAfter,
                        to: after.cert.notAfter,
                        issuer: after.cert.issuer,
                    },
                });
            if (problem && problem !== was)
                events.push({
                    kind: 'problem',
                    data: {
                        which: kind,
                        problem,
                        address: after.address,
                        ...(problem === 'mismatch' && after.cert
                            ? { names: after.cert.names.slice(0, 5).join(', ') }
                            : {}),
                    },
                });
            else if (!problem && was && previous)
                events.push({ kind: 'recovered', data: { which: kind } });
        }
        await this.prisma.$transaction([
            this.prisma.waveDomain.updateMany({
                // Домен могли удалить или поменять порт, пока шла проверка, — тогда итог не нужен.
                where: { uuid: row.uuid, port: row.port },
                data: {
                    front: json(front),
                    server: server ? json(server) : Prisma.DbNull,
                    checkedAt: new Date(now),
                    failStreak: failing ? row.failStreak + 1 : 0,
                },
            }),
            ...(events.length
                ? [
                      this.prisma.waveDomainEvent.createMany({
                          data: events.map((event) => ({
                              domainUuid: row.uuid,
                              zone: row.zone,
                              ...event,
                          })),
                      }),
                  ]
                : []),
        ]);
    }

    /** Адрес сервера за Cloudflare — из записи A/AAAA этого имени в подключённой зоне Cloudflare. */
    private async originOf(name: string): Promise<null | string> {
        try {
            if (!(await this.dns.anyConnected())) return null;
            const data = await this.dns.overview();
            const record = data.records.find(
                (row) =>
                    row.name === name &&
                    (row.type === 'A' || row.type === 'AAAA') &&
                    !isCloudflare(row.content),
            );
            return record?.content ?? null;
        } catch {
            return null;
        }
    }

    private itemView(
        row: WaveDomain,
        zone: IWaveDomainZoneView | null,
        uses: IWaveDomainUse[],
        now: number,
    ): IWaveDomainView {
        const frontCheck = (row.front ?? null) as IWaveCertCheck | null;
        const serverCheck = (row.server ?? null) as IWaveCertCheck | null;
        const front = frontCheck ? { ...frontCheck, ...certState(frontCheck, 'front', now) } : null;
        const server = serverCheck
            ? { ...serverCheck, ...certState(serverCheck, 'server', now) }
            : null;
        const skipped = frontSkipped(frontCheck, serverCheck);
        const shown = [
            ...(front && !skipped ? [['front', front] as const] : []),
            ...(server ? [['server', server] as const] : []),
        ].sort(([, a], [, b]) => toneRank(a.tone) - toneRank(b.tone) || sortDays(a) - sortDays(b));
        const main = shown[0] ?? null;
        const certTone = main ? main[1].tone : 'ok';
        return {
            uuid: row.uuid,
            name: row.name,
            port: row.port,
            serverAddress: row.serverAddress,
            zone: row.zone,
            source: row.source,
            createdAt: row.createdAt.toISOString(),
            checkedAt: row.checkedAt?.toISOString() ?? null,
            failStreak: row.failStreak,
            front,
            server,
            frontSkipped: skipped,
            main: main ? main[0] : null,
            needsServer: !!front?.cloudflare && !server,
            tone: worstTone(certTone, zone?.tone ?? 'ok'),
            sortDays: Math.min(main ? sortDays(main[1]) : 100_000, zone?.days ?? 100_000),
            uses,
        };
    }

    private zoneView(
        zone: string,
        row: null | WaveDomainZone,
        billing: IWaveDomainZoneView['billing'],
        now: number,
    ): IWaveDomainZoneView {
        const registry = row?.expiresAt?.toISOString() ?? null;
        const fromBilling = !registry && !!billing;
        const expiresAt = registry ?? billing?.paidUntil ?? null;
        const days = expiresAt ? daysLeft(expiresAt, now) : null;
        return {
            zone,
            expiresAt,
            registrar: row?.registrar ?? null,
            source: (row?.source ?? 'none') as TWaveZoneSource,
            checkedAt: row?.checkedAt?.toISOString() ?? null,
            days,
            tone: dayTone(days),
            billing,
            fromBilling,
        };
    }

    /** Оплаты вида «Домен» по зонам: дата и ссылка для окна домена. */
    private async billingDomains(): Promise<
        Map<string, NonNullable<IWaveDomainZoneView['billing']>>
    > {
        const items = await this.prisma.waveBillingItem.findMany({
            where: { archivedAt: null, kind: 'domain', domain: { not: null } },
            select: {
                id: true,
                title: true,
                domain: true,
                paidUntil: true,
                amountMinor: true,
                currency: true,
            },
            orderBy: { paidUntil: 'asc' },
        });
        const map = new Map<string, NonNullable<IWaveDomainZoneView['billing']>>();
        for (const item of items) {
            const parsed = parseDomain(item.domain ?? '');
            if ('error' in parsed || map.has(parsed.name)) continue;
            map.set(parsed.name, {
                id: item.id,
                title: item.title,
                paidUntil: item.paidUntil.toISOString(),
                amountMinor: Number(item.amountMinor),
                currency: item.currency,
            });
        }
        return map;
    }

    /** Зоны, которые панель знает точно: из DNS-аккаунтов, уже заведённых доменов и оплат вида «Домен». */
    private async knownZones(): Promise<string[]> {
        const zones = new Set(
            (await this.prisma.waveDomainZone.findMany({ select: { zone: true } })).map(
                (row) => row.zone,
            ),
        );
        for (const name of (await this.billingDomains()).keys()) zones.add(name);
        try {
            if (await this.dns.anyConnected())
                for (const domain of (await this.dns.overview()).domains) zones.add(domain.name);
        } catch {
            // DNS-аккаунт не ответил — зону угадаем по имени.
        }
        return [...zones];
    }

    /** Хосты Ремны: имя, порт и защита (TLS у хоста или у входа профиля). */
    private async hosts(): Promise<IWaveHostRow[]> {
        const rows = await this.prisma.hosts.findMany({
            select: {
                remark: true,
                address: true,
                port: true,
                sni: true,
                securityLayer: true,
                configProfileInbounds: { select: { security: true } },
            },
        });
        return rows.map((row) => ({
            remark: row.remark,
            address: row.address.trim().toLowerCase(),
            port: row.port,
            sni: row.sni?.trim().toLowerCase() || null,
            security:
                row.securityLayer === 'TLS'
                    ? 'tls'
                    : row.securityLayer === 'NONE'
                      ? 'none'
                      : (row.configProfileInbounds?.security ?? 'none').toLowerCase(),
        }));
    }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const notFoundText = () => tl('The domain is not in the list.', 'Домена нет в списке.');
