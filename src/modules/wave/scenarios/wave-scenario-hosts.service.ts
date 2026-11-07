import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { PrismaService } from '@common/database/prisma.service';

import { HostsService } from '@modules/hosts/hosts.service';

import { hostsWithNodes } from '../nodes/wave-host-nodes';
import { renamed } from './wave-scenarios.logic';
import { IWaveScenarioName } from './wave-scenarios.types';

/**
 * Wave: хосты в сценариях. Трогаем только свои хосты ноды (ведут только на неё) — общий с другой нодой пропал бы и у
 * живой. Перед изменением пишем «было → стало» и чья попытка его держит (wave_scenario_holds); одно изменение могут
 * держать попытки двух событий ноды — вернётся, когда отпустят обе. Возвращаем, только если хост не правили вручную.
 * Всё по одной ноде — под её замком в базе: «Вернуть сейчас» из API и планировщик не мешают друг другу.
 */

export type TWaveHoldField = 'disabled' | 'remark';

export interface IWaveNodeHosts {
    own: { disabled: boolean; name: string; uuid: string }[];
    /** Общие с другими нодами — сценарий их не трогает. */
    shared: { name: string; nodes: string[]; uuid: string }[];
}

export interface IWaveHostsApplied {
    /** Уже было так (отключён, с пометкой) — ничего не меняли. */
    already: number;
    changed: number;
    failed: number;
    /** Пример нового имени — для журнала. */
    sample: null | { from: string; to: string };
    shared: string[];
    total: number;
}

export interface IWaveHostsReleased {
    enabled: number;
    failed: number;
    /** Изменения, которые держит ещё и другое событие ноды, — вернутся, когда закончится и оно. */
    held: number;
    /** Имена, которые правили вручную, — не возвращаем. */
    manual: string[];
    renamed: number;
}

/** Неудачных попыток вернуть (ошибка панели) — не больше стольких, потом хост оставляем как есть. */
const MAX_ATTEMPTS = 10;

type THold = Awaited<ReturnType<PrismaService['waveScenarioHold']['findMany']>>[number];

@Injectable()
export class WaveScenarioHostsService {
    private readonly logger = new Logger(WaveScenarioHostsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly moduleRef: ModuleRef,
    ) {}

    /** Хосты ноды: свои и общие с другими нодами (с именами тех нод). */
    public async nodeHosts(nodeUuid: string): Promise<IWaveNodeHosts> {
        const [hosts, nodes] = await Promise.all([
            hostsWithNodes(this.prisma),
            this.prisma.nodes.findMany({ select: { uuid: true, name: true } }),
        ]);
        const names = new Map(nodes.map((node) => [node.uuid, node.name]));
        const result: IWaveNodeHosts = { own: [], shared: [] };
        for (const host of hosts) {
            if (!host.nodeUuids.includes(nodeUuid)) continue;
            if (host.nodeUuids.length === 1)
                result.own.push({ uuid: host.uuid, name: host.name, disabled: host.disabled });
            else
                result.shared.push({
                    uuid: host.uuid,
                    name: host.name,
                    nodes: host.nodeUuids
                        .filter((uuid) => uuid !== nodeUuid)
                        .map((uuid) => names.get(uuid) ?? '—'),
                });
        }
        return result;
    }

    /**
     * Отключить свои хосты ноды. Отключённый не нами — не наш: не трогаем и не вернём. brake — «не больше чем у N
     * нод разом»: подсчёт и отключение под общим замком, иначе несколько упавших разом нод прошли бы проверку
     * одновременно.
     */
    public async disable(
        runUuid: string,
        nodeUuid: string,
        brake: null | number,
    ): Promise<IWaveHostsApplied | { braked: number }> {
        if (brake === null) return this.disableNow(runUuid, nodeUuid);
        return this.locked('brake', async () => {
            // Своих хостов нет — отключать нечего, тормоз ни при чём.
            const { own, shared } = await this.nodeHosts(nodeUuid);
            if (!own.length) return this.empty(0, shared);
            const others = await this.disabledNodes(nodeUuid);
            if (others >= brake) return { braked: others };
            return this.disableNow(runUuid, nodeUuid);
        });
    }

    private async disableNow(runUuid: string, nodeUuid: string): Promise<IWaveHostsApplied> {
        return this.locked(`node:${nodeUuid}`, async () => {
            const { own, shared } = await this.nodeHosts(nodeUuid);
            const result = this.empty(own.length, shared);
            for (const host of own) {
                if (await this.join(host.uuid, 'disabled', runUuid)) {
                    result.already++;
                    continue;
                }
                if (host.disabled) {
                    result.already++;
                    continue;
                }
                await this.hold(host, 'disabled', nodeUuid, runUuid, 'false', 'true');
                if (await this.update(host.uuid, { isDisabled: true }, (row) => row.isDisabled))
                    result.changed++;
                else {
                    result.failed++;
                    await this.drop(host.uuid, 'disabled');
                }
            }
            return result;
        });
    }

    /** Новое имя своим хостам ноды. Пометка уже стоит — второй раз не ставим. */
    public async rename(
        runUuid: string,
        nodeUuid: string,
        name: IWaveScenarioName,
    ): Promise<IWaveHostsApplied> {
        return this.locked(`node:${nodeUuid}`, async () => {
            const { own, shared } = await this.nodeHosts(nodeUuid);
            const result = this.empty(own.length, shared);
            for (const host of own) {
                if (await this.join(host.uuid, 'remark', runUuid)) {
                    result.already++;
                    continue;
                }
                const next = renamed(host.name, name);
                if (next === host.name) {
                    result.already++;
                    continue;
                }
                await this.hold(host, 'remark', nodeUuid, runUuid, host.name, next);
                if (await this.update(host.uuid, { remark: next }, (row) => row.remark === next)) {
                    result.changed++;
                    result.sample ??= { from: host.name, to: next };
                } else {
                    result.failed++;
                    await this.drop(host.uuid, 'remark');
                }
            }
            return result;
        });
    }

    /** Отпустить изменения попытки: что больше никто не держит — вернуть, если не правили вручную. */
    public async release(runUuid: string, nodeUuid: string): Promise<IWaveHostsReleased> {
        return this.locked(`node:${nodeUuid}`, async () => {
            const result: IWaveHostsReleased = {
                enabled: 0,
                renamed: 0,
                held: 0,
                manual: [],
                failed: 0,
            };
            const holds = await this.prisma.waveScenarioHold.findMany({
                where: { runs: { has: runUuid } },
            });
            for (const hold of holds) {
                const rest = hold.runs.filter((uuid) => uuid !== runUuid);
                if (rest.length) {
                    await this.prisma.waveScenarioHold.update({
                        where: { hostUuid_field: { hostUuid: hold.hostUuid, field: hold.field } },
                        data: { runs: rest },
                    });
                    result.held++;
                    continue;
                }
                await this.revert(hold, result);
            }
            return result;
        });
    }

    /** Возвраты, которые не удались (ошибка панели), — ещё раз; держатся не дольше 10 попыток. */
    public async retryOrphans(): Promise<void> {
        const orphans = await this.prisma.waveScenarioHold.findMany({
            where: { runs: { isEmpty: true }, attempts: { lt: MAX_ATTEMPTS } },
        });
        const byNode = new Map<string, THold[]>();
        for (const hold of orphans)
            byNode.set(hold.nodeUuid, [...(byNode.get(hold.nodeUuid) ?? []), hold]);
        for (const [nodeUuid, holds] of byNode) {
            await this.locked(`node:${nodeUuid}`, async () => {
                const result: IWaveHostsReleased = {
                    enabled: 0,
                    renamed: 0,
                    held: 0,
                    manual: [],
                    failed: 0,
                };
                for (const hold of holds) await this.revert(hold, result);
            }).catch((error: unknown) =>
                this.logger.warn(`Scenario hosts retry: ${String(error)}`),
            );
        }
    }

    /** Сколько других нод сейчас с хостами, отключёнными сценарием, — для «не больше чем у 2 нод разом». */
    public async disabledNodes(except: string): Promise<number> {
        const rows = await this.prisma.waveScenarioHold.findMany({
            where: {
                field: 'disabled',
                NOT: { runs: { isEmpty: true } },
                nodeUuid: { not: except },
            },
            distinct: ['nodeUuid'],
            select: { nodeUuid: true },
        });
        return rows.length;
    }

    /** Что держит попытка: хост, что поменяли и держит ли ещё кто-то. */
    public async holdsOf(runUuid: string) {
        const rows = await this.prisma.waveScenarioHold.findMany({
            where: { runs: { has: runUuid } },
            orderBy: { createdAt: 'asc' },
        });
        return rows.map((row) => ({
            hostName: row.hostName,
            field: row.field as TWaveHoldField,
            after: row.after,
            others: row.runs.length - 1,
        }));
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private empty(total: number, shared: IWaveNodeHosts['shared']): IWaveHostsApplied {
        return {
            total,
            changed: 0,
            already: 0,
            failed: 0,
            sample: null,
            shared: shared.map((host) => host.name),
        };
    }

    /** Это изменение уже держит другая попытка — держим вместе, хост не трогаем. */
    private async join(hostUuid: string, field: TWaveHoldField, runUuid: string): Promise<boolean> {
        const hold = await this.prisma.waveScenarioHold.findUnique({
            where: { hostUuid_field: { hostUuid, field } },
        });
        if (!hold) return false;
        // Возврат не удался и хост ничей — снова чей-то: возвращать его будет новая попытка.
        if (!hold.runs.includes(runUuid))
            await this.prisma.waveScenarioHold.update({
                where: { hostUuid_field: { hostUuid, field } },
                data: { runs: [...hold.runs, runUuid], attempts: 0, error: null },
            });
        return true;
    }

    private async hold(
        host: { name: string; uuid: string },
        field: TWaveHoldField,
        nodeUuid: string,
        runUuid: string,
        before: string,
        after: string,
    ): Promise<void> {
        await this.prisma.waveScenarioHold.create({
            data: {
                hostUuid: host.uuid,
                field,
                nodeUuid,
                hostName: host.name,
                before,
                after,
                runs: [runUuid],
            },
        });
    }

    private async drop(hostUuid: string, field: string): Promise<void> {
        await this.prisma.waveScenarioHold.deleteMany({ where: { hostUuid, field } });
    }

    private async revert(hold: THold, result: IWaveHostsReleased): Promise<void> {
        const row = await this.prisma.hosts.findUnique({
            where: { uuid: hold.hostUuid },
            select: { isDisabled: true, remark: true },
        });
        // Хост удалили — возвращать нечего.
        if (!row) return this.drop(hold.hostUuid, hold.field);
        if (hold.field === 'disabled') {
            // Уже включили вручную — делать нечего.
            if (!row.isDisabled) return this.drop(hold.hostUuid, hold.field);
            if (await this.update(hold.hostUuid, { isDisabled: false }, (now) => !now.isDisabled)) {
                result.enabled++;
                return this.drop(hold.hostUuid, hold.field);
            }
        } else {
            // Имя правили вручную — оставляем новое, наше не возвращаем.
            if (row.remark !== hold.after) {
                result.manual.push(row.remark);
                return this.drop(hold.hostUuid, hold.field);
            }
            if (
                await this.update(
                    hold.hostUuid,
                    { remark: hold.before },
                    (now) => now.remark === hold.before,
                )
            ) {
                result.renamed++;
                return this.drop(hold.hostUuid, hold.field);
            }
        }
        result.failed++;
        await this.prisma.waveScenarioHold.update({
            where: { hostUuid_field: { hostUuid: hold.hostUuid, field: hold.field } },
            data: { runs: [], attempts: { increment: 1 }, error: 'update_failed' },
        });
    }

    /** Правка хоста — как в окне Ремны; потом сверка, что в базе действительно так. */
    private async update(
        uuid: string,
        patch: { isDisabled?: boolean; remark?: string },
        verify: (row: { isDisabled: boolean; remark: string }) => boolean,
    ): Promise<boolean> {
        try {
            const hosts = this.moduleRef.get(HostsService, { strict: false });
            const result = await hosts.updateHost({ uuid, ...patch } as never);
            if (!result.isOk) return false;
        } catch (error) {
            this.logger.warn(`Scenario host ${uuid}: ${String(error)}`);
            return false;
        }
        const row = await this.prisma.hosts.findUnique({
            where: { uuid },
            select: { isDisabled: true, remark: true },
        });
        return !!row && verify(row);
    }

    /**
     * Замок в базе (держится до конца задачи): изменения хостов одной ноды из API и планировщика идут по очереди;
     * «brake» — общий, для подсчёта нод с отключёнными хостами. Порядок всегда «общий → нода», без взаимной блокировки.
     * Сами правки хостов идут обычным путём Ремны — на другом соединении, замок им не мешает.
     */
    private async locked<T>(key: string, task: () => Promise<T>): Promise<T> {
        return this.prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wave-scenario:${key}`}))`;
                return task();
            },
            { maxWait: 20_000, timeout: 120_000 },
        );
    }
}
