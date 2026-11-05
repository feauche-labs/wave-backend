import { Prisma } from '@prisma/client';
import { isIP } from 'node:net';

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { PrismaService } from '@common/database/prisma.service';
import { TNodeIps } from '@libs/contracts/models/node-ips.schema';

import { HostsService } from '@modules/hosts/hosts.service';
import { NodesService } from '@modules/nodes/nodes.service';

import { IBsSwitchItem, WaveBsPointsService } from '../integrations/wave-bs-points.service';
import { IWaveDnsRecord } from '../integrations/wave-dns.logic';
import { errorText, WaveDnsService } from '../integrations/wave-dns.service';
import { publicIp, TWaveTcpVerdict } from './wave-check-host';
import { IWaveNodeCheck, WaveNodeChecksService } from './wave-node-checks.service';
import { afterSwitch, hasResult, normalizeIp, summaryOf, switchable } from './wave-reserve.logic';

export { normalizeIp, summaryOf, switchable };

/**
 * Wave: резервные IP ноды (как в nodeservice). Сами адреса лежат в поле Ремны «IP-адреса» с пометкой «Резервный»
 * (терминал Ремны пускает и на них), порядок — порядок в этом поле. Проверки — в истории проверок
 * (wave_node_checks); «был рабочим до», последнее переключение и «Переключать само» — в wave_settings, своя запись
 * на каждую ноду (одна общая запись теряла правки, если две ноды менялись одновременно).
 * Переключение меняет адрес ноды и адрес в хостах, где стоял старый; о нём остаётся след — в событии ноды,
 * в Telegram и в журнале.
 */

const RESERVE_PREFIX = 'nodes.reserve:';
/** Проверка не дала итога — почему, словами окна (запись в истории остаётся). */
const failure = (check: IWaveNodeCheck) =>
    check.error === 'not_public'
        ? 'check_not_public'
        : check.error === 'limit_exceeded'
          ? 'check_limit'
          : 'check_failed';
/** Прежняя общая запись на все ноды — читаем, пока у ноды нет своей. */
const LEGACY_RESERVE_KEY = 'nodes.reserve';
const WHITELIST_KEY = 'nodes.whitelist';
const MAX_RESERVE = 10;

/** Итог проверки адреса — коротко, для таблицы резервных IP. */
export interface IWaveReserveCheck {
    at: string;
    confirmed: boolean;
    error: null | string;
    foreignOk: number;
    foreignTotal: number;
    link: null | string;
    ok: boolean;
    port: number;
    ruOk: number;
    ruTotal: number;
    uuid: string;
    verdict: TWaveTcpVerdict;
}

export interface IWaveReserveSwitch {
    at: string;
    /** manual — вручную из окна; auto — само, по блокировке. */
    by: 'auto' | 'manual';
    from: string;
    to: string;
    /** Кто переключил вручную. */
    user: null | string;
}

/** Запись ноды: «Переключать само», последняя попытка и переключение, с какого адреса когда ушли. */
export interface IWaveReserveStored {
    auto: boolean;
    /** Прошлую попытку автопереключения сорвал Check-Host — повтор скоро, а не через сутки. */
    autoRetrySoon: boolean;
    autoTriedAt: null | string;
    lastSwitch: IWaveReserveSwitch | null;
    wasPrimary: Record<string, string>;
}

export interface IWaveReserveView {
    address: string;
    /** Адрес ноды — домен, а не IP: переключать нельзя. */
    addressIsIp: boolean;
    /** «Переключать само». */
    auto: boolean;
    autoTriedAt: null | string;
    items: { check: IWaveReserveCheck | null; ip: string; wasPrimaryUntil: null | string }[];
    lastSwitch: IWaveReserveSwitch | null;
    port: null | number;
    /** Проверка рабочего адреса; null — не проверяли. */
    primaryCheck: IWaveReserveCheck | null;
}

export interface IWaveSwitchStep {
    detail: string;
    error: null | string;
    kind: 'bs' | 'dns' | 'host' | 'node';
    ok: boolean | null;
    title: string;
}

export interface IWaveSwitchPlan {
    blocked: null | string;
    /** Мосты BS Checker: подключён ли сервис и почему точки могли не прочитаться. */
    bs: { connected: boolean; note: null | string };
    /** DNS: подключён ли сервис записей и почему записи могли не прочитаться. */
    dns: { connected: boolean; note: null | string };
    from: string;
    steps: IWaveSwitchStep[];
    to: string;
}

export interface IWaveSwitchResult {
    plan: IWaveSwitchPlan;
    reserve: IWaveReserveView;
    switched: boolean;
}

/** Итог автопереключения: на какой адрес ушли или какие адреса пробовали. */
export interface IWaveFailover {
    from: string;
    reason: null | string;
    switched: null | string;
    tried: { ip: string; verdict: TWaveTcpVerdict }[];
}

export interface IWaveSwitchTrace {
    bsChanged: number;
    bsFailed: number;
    by: 'auto' | 'manual';
    dnsChanged: number;
    dnsFailed: number;
    from: string;
    hostsChanged: number;
    hostsFailed: number;
    nodeName: string;
    nodeUuid: string;
    to: string;
    user: null | string;
}

@Injectable()
export class WaveNodeReserveService {
    private readonly logger = new Logger(WaveNodeReserveService.name);
    private readonly switching = new Set<string>();
    /** Кто хочет знать о переключениях (монитор пишет в событие и Telegram). */
    private readonly listeners: Array<(trace: IWaveSwitchTrace) => Promise<void> | void> = [];

    constructor(
        private readonly prisma: PrismaService,
        private readonly moduleRef: ModuleRef,
        private readonly checks: WaveNodeChecksService,
        private readonly dns: WaveDnsService,
        private readonly bridges: WaveBsPointsService,
    ) {}

    public onSwitched(listener: (trace: IWaveSwitchTrace) => Promise<void> | void): void {
        this.listeners.push(listener);
    }

    // ── Белый список ────────────────────────────────────────────────────────────────

    public async whitelist(): Promise<string[]> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: WHITELIST_KEY } });
        return Array.isArray(row?.value)
            ? row.value.filter((item): item is string => typeof item === 'string')
            : [];
    }

    public async setWhitelist(uuid: string, whitelist: boolean): Promise<string[]> {
        await this.node(uuid);
        const current = new Set(await this.whitelist());
        if (whitelist) current.add(uuid);
        else current.delete(uuid);
        const value = [...current];
        await this.prisma.waveSetting.upsert({
            where: { key: WHITELIST_KEY },
            create: { key: WHITELIST_KEY, value },
            update: { value },
        });
        return value;
    }

    // ── Резервные IP ────────────────────────────────────────────────────────────────

    public async get(uuid: string): Promise<IWaveReserveView> {
        const node = await this.node(uuid);
        const stored = await this.stored(uuid);
        const reserves = this.reserveIps(node.ips);
        const addresses = [node.address, ...reserves];
        const [good, any] = await Promise.all([
            this.checks.latestGood(uuid, addresses),
            this.checks.latest(uuid, addresses),
        ]);
        // Итог — последний настоящий; нет его — последняя попытка (покажет, почему нет итога). Адрес, с которого
        // ушли, — непроверенный, пока его не проверят заново.
        const summary = (address: string) => {
            const since = address === node.address ? null : stored.wasPrimary[address];
            const check =
                afterSwitch(good.get(address), since) ?? afterSwitch(any.get(address), since);
            return check ? summaryOf(check) : null;
        };
        const addressIsIp = isIP(node.address) !== 0;
        return {
            address: node.address,
            port: node.port,
            addressIsIp,
            auto: stored.auto && reserves.length > 0 && addressIsIp,
            autoTriedAt: stored.autoTriedAt,
            items: reserves.map((ip) => ({
                ip,
                check: summary(ip),
                wasPrimaryUntil: stored.wasPrimary[ip] ?? null,
            })),
            lastSwitch: stored.lastSwitch,
            primaryCheck: summary(node.address),
        };
    }

    /** Проверить рабочий адрес ноды: открывается ли он из России сейчас. */
    public async checkPrimary(uuid: string): Promise<IWaveReserveView> {
        const node = await this.node(uuid);
        const check = await this.checks.run(uuid, node.address, 'manual');
        if (!hasResult(check)) throw new BadRequestException(failure(check));
        return this.get(uuid);
    }

    /** Добавить адрес и сразу проверить его (до полуминуты). */
    public async add(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalizeIp(rawIp);
        if (!isIP(ip)) throw new BadRequestException('not_ip');
        if (!publicIp(ip)) throw new BadRequestException('not_public');
        const before = await this.node(uuid);
        this.assertAddable(before, ip);

        await this.checks.run(uuid, ip, 'reserve');
        // Пока шла проверка, список могли поменять в другом окне — сверяемся заново и не затираем чужие правки.
        const node = await this.node(uuid);
        this.assertAddable(node, ip);
        const others = node.ips.filter((item) => normalizeIp(item.ip) !== ip);
        await this.saveIps(uuid, [...others, { ip, status: 'RESERVE' }]);
        return this.get(uuid);
    }

    public async check(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalizeIp(rawIp);
        const node = await this.node(uuid);
        if (!this.reserveIps(node.ips).includes(ip)) throw new NotFoundException('not_reserve');
        const check = await this.checks.run(uuid, ip, 'reserve');
        if (!hasResult(check)) throw new BadRequestException(failure(check));
        return this.get(uuid);
    }

    public async remove(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalizeIp(rawIp);
        const node = await this.node(uuid);
        const rest = node.ips.filter(
            (item) => !(item.status === 'RESERVE' && normalizeIp(item.ip) === ip),
        );
        await this.saveIps(uuid, rest);
        await this.update(uuid, (stored) => {
            delete stored.wasPrimary[ip];
            // Убрали последний резервный — «Переключать само» выключается: переключать не на что.
            if (!this.reserveIps(rest).length) stored.auto = false;
        });
        return this.get(uuid);
    }

    /** Новый порядок резервных — тот же набор адресов, иначе список успел измениться. */
    public async order(uuid: string, ips: unknown): Promise<IWaveReserveView> {
        if (!Array.isArray(ips) || ips.some((ip) => typeof ip !== 'string')) {
            throw new BadRequestException('ips expected');
        }
        const next = (ips as string[]).map(normalizeIp);
        const node = await this.node(uuid);
        const current = this.reserveIps(node.ips);
        if (next.length !== current.length || next.some((ip) => !current.includes(ip))) {
            throw new ConflictException('list_changed');
        }
        const others = node.ips.filter((item) => item.status !== 'RESERVE');
        await this.saveIps(uuid, [
            ...others,
            ...next.map((ip) => ({ ip, status: 'RESERVE' as const })),
        ]);
        return this.get(uuid);
    }

    /** «Переключать само»: без резервных адресов и у ноды с адресом-доменом (его меняют в DNS) включить нельзя. */
    public async setAuto(uuid: string, auto: boolean): Promise<IWaveReserveView> {
        const node = await this.node(uuid);
        if (auto && isIP(node.address) === 0) throw new BadRequestException('address_is_domain');
        if (auto && !this.reserveIps(node.ips).length) throw new BadRequestException('no_reserves');
        await this.update(uuid, (stored) => {
            stored.auto = auto;
        });
        return this.get(uuid);
    }

    /** Что поменяется при переключении — без изменений. */
    public async plan(uuid: string, rawTo: string): Promise<IWaveSwitchPlan> {
        return (await this.planWithRecords(uuid, rawTo)).plan;
    }

    /** План, DNS-записи и мосты BS Checker со старым IP, которые поменяются вместе с нодой. */
    private async planWithRecords(
        uuid: string,
        rawTo: string,
    ): Promise<{ bridges: IBsSwitchItem[]; plan: IWaveSwitchPlan; records: IWaveDnsRecord[] }> {
        const to = normalizeIp(rawTo);
        const node = await this.node(uuid);
        const from = node.address;
        const blocked =
            isIP(from) === 0
                ? 'address_is_domain'
                : !this.reserveIps(node.ips).includes(to)
                  ? 'not_reserve'
                  : null;
        const [hosts, dns, connected, bridges, bsConnected] = await Promise.all([
            this.hostsOn(from),
            blocked
                ? Promise.resolve({ records: [] as IWaveDnsRecord[], note: null })
                : this.dns.recordsOn(from),
            this.dns.anyConnected(),
            blocked
                ? Promise.resolve({ items: [] as IBsSwitchItem[], note: null })
                : this.bridges.on(from),
            this.bridges.connected(),
        ]);
        const plan: IWaveSwitchPlan = {
            from,
            to,
            blocked,
            dns: { connected, note: dns.note },
            bs: { connected: bsConnected, note: bridges.note },
            steps: [
                {
                    kind: 'node',
                    title: node.name,
                    detail: `${from} → ${to}`,
                    ok: null,
                    error: null,
                },
                ...hosts.map((host) => ({
                    kind: 'host' as const,
                    title: host.remark,
                    detail: `${from} → ${to}`,
                    ok: null,
                    error: null,
                })),
                ...dns.records.map((record) => ({
                    kind: 'dns' as const,
                    title: record.name,
                    detail: `${record.type} ${from} → ${to}`,
                    ok: null,
                    error: null,
                })),
                ...bridges.items.map((item) => ({
                    kind: 'bs' as const,
                    title: item.name,
                    detail: item.ports.map((port) => `${from}:${port} → ${to}:${port}`).join(', '),
                    ok: null,
                    error: null,
                })),
            ],
        };
        return { plan, records: dns.records, bridges: bridges.items };
    }

    /**
     * Переключить ноду на резервный адрес: сначала адрес ноды (Ремна переподключит ноду), потом хосты со старым
     * адресом. Не сменился адрес ноды — хосты не трогаем. Прежний адрес становится резервным; его прежняя проверка
     * остаётся в истории, но переключиться на него обратно можно только после новой (свежей) проверки.
     */
    public async switchTo(
        uuid: string,
        rawTo: string,
        actor: { by: 'auto' | 'manual'; user: null | string },
    ): Promise<IWaveSwitchResult> {
        if (this.switching.has(uuid)) throw new ConflictException('switch_in_progress');
        this.switching.add(uuid);
        try {
            const { plan, records, bridges } = await this.planWithRecords(uuid, rawTo);
            if (plan.blocked) throw new BadRequestException(plan.blocked);
            const node = await this.node(uuid);
            const { from, to } = plan;
            // Вручную — только на адрес, который отвечал при свежей проверке (само проверяет прямо перед этим).
            if (actor.by === 'manual') {
                const stored = await this.stored(uuid);
                const latest = afterSwitch(
                    (await this.checks.latestGood(uuid, [to])).get(to),
                    stored.wasPrimary[to],
                );
                if (!switchable(latest ? summaryOf(latest) : null)) {
                    throw new BadRequestException('not_checked');
                }
            }

            const [nodeStep, ...rest] = plan.steps;
            const hostSteps = rest.filter((step) => step.kind === 'host');
            const dnsSteps = rest.filter((step) => step.kind === 'dns');
            const bsSteps = rest.filter((step) => step.kind === 'bs');
            const nodes = this.moduleRef.get(NodesService, { strict: false });
            const ips: TNodeIps = [
                ...node.ips.filter(
                    (item) =>
                        normalizeIp(item.ip) !== to && normalizeIp(item.ip) !== normalizeIp(from),
                ),
                { ip: from, status: 'RESERVE' },
            ];
            const updated = await nodes.updateNode({ uuid, address: to, ips } as never);
            nodeStep.ok = updated.isOk;
            nodeStep.error = updated.isOk ? null : (updated.message ?? 'update_failed');

            if (!updated.isOk) {
                for (const step of rest) {
                    step.ok = false;
                    step.error = 'skipped';
                }
                return { plan, reserve: await this.get(uuid), switched: false };
            }

            const hosts = this.moduleRef.get(HostsService, { strict: false });
            const rows = await this.hostsOn(from);
            for (const [index, row] of rows.entries()) {
                const step = hostSteps[index];
                try {
                    const result = await hosts.updateHost({ uuid: row.uuid, address: to } as never);
                    if (step) {
                        step.ok = result.isOk;
                        step.error = result.isOk ? null : (result.message ?? 'update_failed');
                    }
                } catch (error) {
                    this.logger.warn(`Reserve switch, host ${row.uuid}: ${String(error)}`);
                    if (step) {
                        step.ok = false;
                        step.error = 'update_failed';
                    }
                }
            }

            // DNS-записи со старым IP: адрес берётся у ноды — Ремна уже должна показывать новый.
            const seen = await this.prisma.nodes.findUnique({
                where: { uuid },
                select: { address: true },
            });
            for (const [index, record] of records.entries()) {
                const step = dnsSteps[index];
                if (!step) continue;
                if (normalizeIp(seen?.address ?? '') !== to) {
                    step.ok = false;
                    step.error = 'node_not_updated';
                    continue;
                }
                try {
                    await this.dns.apply(
                        { recordId: record.id, nodeUuid: uuid, expected: record.content },
                        'switch',
                        actor.user,
                    );
                    step.ok = true;
                } catch (error) {
                    // Автозамена могла успеть раньше: запись уже на новом адресе — это не ошибка.
                    const already = await this.dns
                        .overview(true)
                        .then((data) =>
                            data.records.some(
                                (item) =>
                                    item.name === record.name &&
                                    item.type === record.type &&
                                    normalizeIp(item.content) === to,
                            ),
                        )
                        .catch(() => false);
                    step.ok = already;
                    step.error = already ? null : errorText(error);
                }
            }

            // Мосты BS Checker: выходы со старым IP — на новый (тот же порт, вес и роль). Адрес ноды не сменился —
            // не трогаем: мост останется на рабочем адресе. Точки разные — меняем разом: медленный ответ сервиса по
            // одной точке не задерживает остальные и сообщение о переключении.
            await Promise.all(
                bridges.map(async (item, index) => {
                    const step = bsSteps[index];
                    if (!step) return;
                    if (normalizeIp(seen?.address ?? '') !== to) {
                        step.ok = false;
                        step.error = 'node_not_updated';
                        return;
                    }
                    const result = await this.bridges.replaceAddress(item, from, to, actor.user);
                    step.ok = result.ok;
                    step.error = result.error;
                }),
            );

            const at = new Date().toISOString();
            await this.update(uuid, (stored) => {
                delete stored.wasPrimary[to];
                stored.wasPrimary[normalizeIp(from)] = at;
                stored.lastSwitch = { at, from, to, by: actor.by, user: actor.user };
            });
            const trace: IWaveSwitchTrace = {
                nodeUuid: uuid,
                nodeName: node.name,
                from,
                to,
                by: actor.by,
                user: actor.user,
                hostsChanged: hostSteps.filter((step) => step.ok).length,
                hostsFailed: hostSteps.filter((step) => step.ok === false).length,
                dnsChanged: dnsSteps.filter((step) => step.ok).length,
                dnsFailed: dnsSteps.filter((step) => step.ok === false).length,
                bsChanged: bsSteps.filter((step) => step.ok).length,
                bsFailed: bsSteps.filter((step) => step.ok === false).length,
            };
            for (const listener of this.listeners) {
                try {
                    await listener(trace);
                } catch (error) {
                    this.logger.warn(`Reserve switch trace: ${String(error)}`);
                }
            }
            return { plan, reserve: await this.get(uuid), switched: true };
        } finally {
            this.switching.delete(uuid);
        }
    }

    /**
     * Автопереключение: резервные по порядку, каждому — свежая проверка; первый, что открывается отовсюду, —
     * переключаем. Ремна не сменила адрес ноды — дальше не пробуем (дело не в адресе). Ни один резервный не
     * проверился (Check-Host не ответил) — это не «резервные не отвечают»: причина check_failed.
     */
    public async failover(uuid: string): Promise<IWaveFailover> {
        const node = await this.node(uuid);
        const result: IWaveFailover = {
            from: node.address,
            switched: null,
            tried: [],
            reason: null,
        };
        let answered = 0;
        for (const ip of this.reserveIps(node.ips)) {
            const check = await this.checks.run(uuid, ip, 'auto');
            result.tried.push({ ip, verdict: check.verdict });
            if (!hasResult(check)) continue;
            answered++;
            if (check.verdict !== 'reachable') continue;
            const switched = await this.switchTo(uuid, ip, { by: 'auto', user: null });
            if (switched.switched) {
                result.switched = ip;
            } else {
                result.reason = switched.plan.steps[0]?.error ?? 'update_failed';
            }
            return result;
        }
        result.reason = result.tried.length && !answered ? 'check_failed' : 'none_reachable';
        return result;
    }

    /** Отметить попытку автопереключения: неудачная ждёт сутки, сорванная Check-Host — 10 минут. */
    public async markAutoTried(uuid: string, retrySoon = false): Promise<void> {
        await this.update(uuid, (stored) => {
            stored.autoTriedAt = new Date().toISOString();
            stored.autoRetrySoon = retrySoon;
        });
    }

    /** Запись ноды как есть сейчас — автопереключение перечитывает её прямо перед попыткой. */
    public async record(uuid: string): Promise<IWaveReserveStored> {
        return this.stored(uuid);
    }

    /** Ноды с включённым «Переключать само» и их записи — для планировщика. */
    public async autoNodes(): Promise<Map<string, IWaveReserveStored>> {
        const rows = await this.prisma.waveSetting.findMany({
            where: { key: { startsWith: RESERVE_PREFIX } },
        });
        const result = new Map<string, IWaveReserveStored>();
        for (const row of rows) {
            const stored = this.parse(row.value);
            if (stored.auto) result.set(row.key.slice(RESERVE_PREFIX.length), stored);
        }
        return result;
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private assertAddable(node: { address: string; ips: TNodeIps }, ip: string): void {
        if (normalizeIp(node.address) === ip) throw new BadRequestException('is_primary');
        const reserves = this.reserveIps(node.ips);
        if (reserves.includes(ip)) throw new BadRequestException('duplicate');
        if (reserves.length >= MAX_RESERVE) throw new BadRequestException('too_many');
    }

    /** Хосты Ремны с этим адресом (IPv6 — в любом написании). */
    private async hostsOn(address: string): Promise<{ remark: string; uuid: string }[]> {
        const target = normalizeIp(address);
        const rows = await this.prisma.hosts.findMany({
            select: { uuid: true, remark: true, address: true },
            orderBy: { viewPosition: 'asc' },
        });
        return rows
            .filter((row) => normalizeIp(row.address) === target)
            .map(({ uuid, remark }) => ({ uuid, remark }));
    }

    private async node(uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true, name: true, address: true, port: true, ips: true },
        });
        if (!node) throw new NotFoundException('Node not found');
        return { ...node, ips: (node.ips ?? []) as TNodeIps };
    }

    private reserveIps(ips: TNodeIps): string[] {
        return ips.filter((item) => item.status === 'RESERVE').map((item) => normalizeIp(item.ip));
    }

    /** «IP-адреса» меняем через Ремну — как если бы их поправили в её окне. */
    private async saveIps(uuid: string, ips: TNodeIps): Promise<void> {
        const nodes = this.moduleRef.get(NodesService, { strict: false });
        const result = await nodes.updateNode({ uuid, ips } as never);
        if (!result.isOk) throw new BadRequestException(result.message ?? 'update_failed');
    }

    private parse(value: unknown): IWaveReserveStored {
        const raw = (
            value && typeof value === 'object' ? value : {}
        ) as Partial<IWaveReserveStored> & {
            lastSwitch?: { by?: unknown } & Partial<IWaveReserveSwitch>;
        };
        const last = raw.lastSwitch;
        return {
            auto: raw.auto === true,
            autoRetrySoon: raw.autoRetrySoon === true,
            autoTriedAt: typeof raw.autoTriedAt === 'string' ? raw.autoTriedAt : null,
            wasPrimary: { ...raw.wasPrimary },
            // В старой записи «by» — имя администратора; теперь — кто переключил (вручную/само) и имя отдельно.
            lastSwitch:
                last && last.from && last.to && last.at
                    ? {
                          at: last.at,
                          from: last.from,
                          to: last.to,
                          by: last.by === 'auto' ? 'auto' : 'manual',
                          user:
                              typeof last.user === 'string'
                                  ? last.user
                                  : typeof last.by === 'string' && last.by !== 'manual'
                                    ? last.by
                                    : null,
                      }
                    : null,
        };
    }

    private async stored(uuid: string): Promise<IWaveReserveStored> {
        const own = await this.prisma.waveSetting.findUnique({
            where: { key: `${RESERVE_PREFIX}${uuid}` },
        });
        if (own) return this.parse(own.value);
        const legacy = await this.prisma.waveSetting.findUnique({
            where: { key: LEGACY_RESERVE_KEY },
        });
        const map = (legacy?.value ?? {}) as Record<string, unknown>;
        return this.parse(map && typeof map === 'object' ? map[uuid] : undefined);
    }

    private async update(
        uuid: string,
        change: (stored: IWaveReserveStored) => void,
    ): Promise<void> {
        const stored = await this.stored(uuid);
        change(stored);
        const key = `${RESERVE_PREFIX}${uuid}`;
        const value = stored as unknown as Prisma.InputJsonValue;
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value },
            update: { value },
        });
    }
}
