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

import { IWaveTcpReport, publicIp, TWaveTcpVerdict, WaveCheckHost } from './wave-check-host';

/**
 * Wave: резервные IP ноды (как в nodeservice). Сами адреса лежат в поле Ремны «IP-адреса» с пометкой «Резервный»
 * (терминал Ремны пускает и на них), порядок — порядок в этом поле. Итоги проверок, «был рабочим до» и последнее
 * переключение — в wave_settings. Переключение меняет адрес ноды и адрес в хостах, где стоял старый.
 */

const RESERVE_KEY = 'nodes.reserve';
const WHITELIST_KEY = 'nodes.whitelist';
const MAX_RESERVE = 10;

export interface IWaveReserveCheck {
    at: string;
    error: null | string;
    foreignOk: number;
    foreignTotal: number;
    link: null | string;
    ok: boolean;
    port: number;
    ruOk: number;
    ruTotal: number;
    verdict: TWaveTcpVerdict;
}

interface ISwitch {
    at: string;
    by: null | string;
    from: string;
    to: string;
}

interface IStored {
    checks: Record<string, IWaveReserveCheck>;
    lastSwitch: ISwitch | null;
    /** Последняя проверка рабочего адреса — отвечает ли он сам из России. */
    primary: null | { address: string; check: IWaveReserveCheck };
    wasPrimary: Record<string, string>;
}

export interface IWaveReserveView {
    address: string;
    /** Адрес ноды — домен, а не IP: переключать нельзя. */
    addressIsIp: boolean;
    items: { check: IWaveReserveCheck | null; ip: string; wasPrimaryUntil: null | string }[];
    lastSwitch: ISwitch | null;
    port: null | number;
    /** Проверка рабочего адреса; null — не проверяли или адрес с тех пор сменился. */
    primaryCheck: IWaveReserveCheck | null;
}

export interface IWaveSwitchStep {
    detail: string;
    error: null | string;
    kind: 'host' | 'node';
    ok: boolean | null;
    title: string;
}

export interface IWaveSwitchPlan {
    blocked: null | string;
    from: string;
    steps: IWaveSwitchStep[];
    to: string;
}

const normalize = (ip: string) => {
    const value = ip.trim();
    // IPv6 — в одном написании, чтобы не было двух одинаковых адресов разного вида.
    if (isIP(value) === 6) {
        try {
            return new URL(`http://[${value}]/`).hostname.slice(1, -1);
        } catch {
            return value.toLowerCase();
        }
    }
    return value;
};

const toCheck = (report: IWaveTcpReport): IWaveReserveCheck => ({
    at: new Date().toISOString(),
    ok: report.verdict === 'reachable',
    verdict: report.verdict,
    port: report.port,
    ruOk: report.ruOk,
    ruTotal: report.ruTotal,
    foreignOk: report.foreignOk,
    foreignTotal: report.foreignTotal,
    link: report.link,
    error: report.error,
});

@Injectable()
export class WaveNodeReserveService {
    private readonly logger = new Logger(WaveNodeReserveService.name);
    private readonly switching = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly moduleRef: ModuleRef,
        private readonly checkHost: WaveCheckHost,
    ) {}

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
        return {
            address: node.address,
            port: node.port,
            addressIsIp: isIP(node.address) !== 0,
            items: this.reserveIps(node.ips).map((ip) => ({
                ip,
                check: stored.checks[ip] ?? null,
                wasPrimaryUntil: stored.wasPrimary[ip] ?? null,
            })),
            lastSwitch: stored.lastSwitch,
            primaryCheck:
                stored.primary && stored.primary.address === node.address
                    ? stored.primary.check
                    : null,
        };
    }

    /** Проверить рабочий адрес ноды: отвечает ли он из России сейчас. */
    public async checkPrimary(uuid: string): Promise<IWaveReserveView> {
        const node = await this.node(uuid);
        if (isIP(node.address) === 0) throw new BadRequestException('address_is_domain');
        const check = toCheck(await this.checkHost.checkServer(node.address, node.port));
        await this.update(uuid, (stored) => {
            stored.primary = { address: node.address, check };
        });
        return this.get(uuid);
    }

    /** Добавить адрес и сразу проверить его. */
    public async add(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalize(rawIp);
        if (!isIP(ip)) throw new BadRequestException('not_ip');
        if (!publicIp(ip)) throw new BadRequestException('not_public');
        const node = await this.node(uuid);
        if (normalize(node.address) === ip) throw new BadRequestException('is_primary');
        const reserves = this.reserveIps(node.ips);
        if (reserves.includes(ip)) throw new BadRequestException('duplicate');
        if (reserves.length >= MAX_RESERVE) throw new BadRequestException('too_many');

        const check = toCheck(await this.checkHost.checkServer(ip, node.port));
        // Адрес мог стоять в «IP-адресах» с другой пометкой — делаем его резервным, а не добавляем второй раз.
        const others = node.ips.filter((item) => normalize(item.ip) !== ip);
        await this.saveIps(uuid, [...others, { ip, status: 'RESERVE' }]);
        await this.update(uuid, (stored) => {
            stored.checks[ip] = check;
        });
        return this.get(uuid);
    }

    public async check(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalize(rawIp);
        const node = await this.node(uuid);
        if (!this.reserveIps(node.ips).includes(ip)) throw new NotFoundException('not_reserve');
        const check = toCheck(await this.checkHost.checkServer(ip, node.port));
        await this.update(uuid, (stored) => {
            stored.checks[ip] = check;
        });
        return this.get(uuid);
    }

    public async remove(uuid: string, rawIp: string): Promise<IWaveReserveView> {
        const ip = normalize(rawIp);
        const node = await this.node(uuid);
        await this.saveIps(
            uuid,
            node.ips.filter((item) => !(item.status === 'RESERVE' && normalize(item.ip) === ip)),
        );
        await this.update(uuid, (stored) => {
            delete stored.checks[ip];
            delete stored.wasPrimary[ip];
        });
        return this.get(uuid);
    }

    /** Новый порядок резервных — тот же набор адресов, иначе список успел измениться. */
    public async order(uuid: string, ips: unknown): Promise<IWaveReserveView> {
        if (!Array.isArray(ips) || ips.some((ip) => typeof ip !== 'string')) {
            throw new BadRequestException('ips expected');
        }
        const next = (ips as string[]).map(normalize);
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

    /** Что поменяется при переключении — без изменений. */
    public async plan(uuid: string, rawTo: string): Promise<IWaveSwitchPlan> {
        const to = normalize(rawTo);
        const node = await this.node(uuid);
        const from = node.address;
        const blocked =
            isIP(from) === 0
                ? 'address_is_domain'
                : !this.reserveIps(node.ips).includes(to)
                  ? 'not_reserve'
                  : null;
        const hosts = await this.prisma.hosts.findMany({
            where: { address: from },
            select: { uuid: true, remark: true },
            orderBy: { viewPosition: 'asc' },
        });
        return {
            from,
            to,
            blocked,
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
            ],
        };
    }

    /**
     * Переключить ноду на резервный адрес: сначала адрес ноды (Ремна переподключит ноду), потом хосты со старым
     * адресом. Не сменился адрес ноды — хосты не трогаем. Прежний адрес становится резервным.
     */
    public async switchTo(
        uuid: string,
        rawTo: string,
        by: null | string,
    ): Promise<{ plan: IWaveSwitchPlan; reserve: IWaveReserveView }> {
        if (this.switching.has(uuid)) throw new ConflictException('switch_in_progress');
        this.switching.add(uuid);
        try {
            const plan = await this.plan(uuid, rawTo);
            if (plan.blocked) throw new BadRequestException(plan.blocked);
            const node = await this.node(uuid);
            const { from, to } = plan;

            const [nodeStep, ...hostSteps] = plan.steps;
            const nodes = this.moduleRef.get(NodesService, { strict: false });
            const ips: TNodeIps = [
                ...node.ips.filter(
                    (item) => normalize(item.ip) !== to && normalize(item.ip) !== normalize(from),
                ),
                { ip: from, status: 'RESERVE' },
            ];
            const updated = await nodes.updateNode({ uuid, address: to, ips } as never);
            nodeStep.ok = updated.isOk;
            nodeStep.error = updated.isOk ? null : (updated.message ?? 'update_failed');

            if (!updated.isOk) {
                for (const step of hostSteps) {
                    step.ok = false;
                    step.error = 'skipped';
                }
                return { plan, reserve: await this.get(uuid) };
            }

            const hosts = this.moduleRef.get(HostsService, { strict: false });
            const rows = await this.prisma.hosts.findMany({
                where: { address: from },
                select: { uuid: true },
                orderBy: { viewPosition: 'asc' },
            });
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

            const at = new Date().toISOString();
            await this.update(uuid, (stored) => {
                delete stored.checks[to];
                delete stored.wasPrimary[to];
                stored.wasPrimary[from] = at;
                stored.lastSwitch = { at, from, to, by };
            });
            return { plan, reserve: await this.get(uuid) };
        } finally {
            this.switching.delete(uuid);
        }
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private async node(uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true, name: true, address: true, port: true, ips: true },
        });
        if (!node) throw new NotFoundException('Node not found');
        return { ...node, ips: (node.ips ?? []) as TNodeIps };
    }

    private reserveIps(ips: TNodeIps): string[] {
        return ips.filter((item) => item.status === 'RESERVE').map((item) => normalize(item.ip));
    }

    /** «IP-адреса» меняем через Ремну — как если бы их поправили в её окне. */
    private async saveIps(uuid: string, ips: TNodeIps): Promise<void> {
        const nodes = this.moduleRef.get(NodesService, { strict: false });
        const result = await nodes.updateNode({ uuid, ips } as never);
        if (!result.isOk) throw new BadRequestException(result.message ?? 'update_failed');
    }

    private async stored(uuid: string): Promise<IStored> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: RESERVE_KEY } });
        const map = (row?.value ?? {}) as Record<string, Partial<IStored>>;
        const value = map && typeof map === 'object' ? map[uuid] : undefined;
        return {
            checks: { ...value?.checks },
            wasPrimary: { ...value?.wasPrimary },
            lastSwitch: value?.lastSwitch ?? null,
            primary: value?.primary ?? null,
        };
    }

    private async update(uuid: string, change: (stored: IStored) => void): Promise<void> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: RESERVE_KEY } });
        const map = {
            ...((row?.value && typeof row.value === 'object' ? row.value : {}) as Record<
                string,
                IStored
            >),
        };
        const stored = await this.stored(uuid);
        change(stored);
        map[uuid] = stored;
        await this.prisma.waveSetting.upsert({
            where: { key: RESERVE_KEY },
            create: { key: RESERVE_KEY, value: map as unknown as Prisma.InputJsonValue },
            update: { value: map as unknown as Prisma.InputJsonValue },
        });
    }
}
