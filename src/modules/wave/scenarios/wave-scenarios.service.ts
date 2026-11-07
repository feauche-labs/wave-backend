import { isIP } from 'node:net';

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { TNodeIps } from '@libs/contracts/models/node-ips.schema';

import { DPI_KEY_USER } from '../integrations/wave-dpi.service';
import { WaveIntegrationsService } from '../integrations/wave-integrations.service';
import { WaveIncidentNotifierService } from '../monitor/wave-incident-notifier.service';
import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveScenarioHostsService } from './wave-scenario-hosts.service';
import { runView, WaveScenarioRunsService } from './wave-scenario-runs.service';
import { WaveScenarioSettingsService } from './wave-scenario-settings.service';
import { scenarioRestoredMessage } from './wave-scenarios.messages';

/**
 * Wave: сценарии для страницы «Сценарии», окна ноды и страницы события (процесс API): таблица, свои правила нод с
 * их хостами, журнал попыток, «Вернуть сейчас». Сами шаги выполняет планировщик (WaveScenarioEngineService).
 */
@Injectable()
export class WaveScenariosService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly settings: WaveScenarioSettingsService,
        private readonly runs: WaveScenarioRunsService,
        private readonly hosts: WaveScenarioHostsService,
        private readonly incidents: WaveIncidentsService,
        private readonly notifier: WaveIncidentNotifierService,
        private readonly integrations: WaveIntegrationsService,
    ) {}

    /** Страница: общая таблица, ноды со своими правилами, готов ли DPI Checker, последние попытки. */
    public async overview() {
        const settings = await this.settings.get();
        const [rules, nodes, dpi, runs] = await Promise.all([
            this.settings.nodeRules(settings),
            this.prisma.nodes.findMany({
                select: { uuid: true, name: true, countryCode: true },
                orderBy: { viewPosition: 'asc' },
            }),
            this.dpiReady(),
            this.runs.list({ size: 5 }),
        ]);
        return {
            settings,
            nodes: nodes.map((node) => ({ ...node, rules: rules.get(node.uuid) ?? null })),
            dpi,
            runs,
        };
    }

    public async save(body: unknown) {
        if (!body || typeof body !== 'object') throw new BadRequestException('settings expected');
        return this.settings.save(body);
    }

    /** Окно ноды и «Свои правила»: правила ноды, её хосты (свои и общие), резервные IP, последние попытки. */
    public async node(uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true, name: true, countryCode: true, address: true, ips: true },
        });
        if (!node) throw new NotFoundException('Node not found');
        const [rules, hosts, runs] = await Promise.all([
            this.settings.nodeRule(uuid),
            this.hosts.nodeHosts(uuid),
            this.runs.list({ node: uuid, size: 5 }),
        ]);
        // Что сейчас держит сценарий: пример нового имени — от прежнего имени, а не от уже изменённого.
        const holds = await this.prisma.waveScenarioHold.findMany({
            where: { hostUuid: { in: hosts.own.map((host) => host.uuid) } },
        });
        return {
            uuid: node.uuid,
            name: node.name,
            countryCode: node.countryCode,
            addressIsIp: isIP(node.address) !== 0,
            reserves: ((node.ips ?? []) as TNodeIps).filter((item) => item.status === 'RESERVE')
                .length,
            rules,
            hosts: {
                ...hosts,
                own: hosts.own.map((host) => ({
                    ...host,
                    original:
                        holds.find((hold) => hold.hostUuid === host.uuid && hold.field === 'remark')
                            ?.before ?? null,
                    heldDisabled: holds.some(
                        (hold) => hold.hostUuid === host.uuid && hold.field === 'disabled',
                    ),
                })),
            },
            runs,
        };
    }

    public async saveNode(uuid: string, body: unknown) {
        await this.requireNode(uuid);
        await this.settings.saveNodeRules(uuid, body);
        return this.node(uuid);
    }

    public async removeNode(uuid: string) {
        await this.requireNode(uuid);
        await this.settings.removeNodeRules(uuid);
        return this.node(uuid);
    }

    public list(query: { node?: string; size?: number; start?: number }) {
        return this.runs.list(query);
    }

    /**
     * «Вернуть сейчас»: хосты включить, имена вернуть (что правили вручную — не трогаем). Событие ещё открыто —
     * сценарий не трогает эту ноду до его конца. Резервный IP остаётся.
     */
    public async restoreNow(uuid: string, by: string) {
        const run = await this.runs.get(uuid);
        if (!run) throw new NotFoundException('Run not found');
        if (run.restore !== 'held' && run.restore !== 'kept')
            throw new BadRequestException('nothing_to_restore');
        const res = await this.hosts.release(run.uuid, run.nodeUuid);
        await this.runs.update(uuid, {
            restore: 'restored',
            restoredAt: new Date(),
            restoredBy: by,
        });
        await this.runs.note(run, {
            step: 'restore',
            code: 'manual',
            tone: res.failed ? 'warn' : 'ok',
            data: {
                by,
                enabled: res.enabled,
                renamed: res.renamed,
                held: res.held,
                failed: res.failed,
                manual: res.manual.join(', ') || null,
            },
        });
        const incident = await this.incidents.get(run.incidentUuid);
        if (incident?.status === 'open') {
            await this.incidents.patchDetails(incident.uuid, { scenarioOff: true });
            // Ещё не начатые попытки этого события больше не нужны.
            await this.prisma.waveScenarioRun.updateMany({
                where: { incidentUuid: incident.uuid, status: 'waiting', stage: 'guard' },
                data: { status: 'cancelled', finishedAt: new Date() },
            });
        }
        this.notifier.scenario(
            run.nodeUuid,
            scenarioRestoredMessage({ nodeName: run.nodeName, by, ...res }),
            true,
        );
        const fresh = await this.runs.get(uuid);
        return fresh ? runView(fresh) : null;
    }

    private async requireNode(uuid: string): Promise<void> {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true },
        });
        if (!node) throw new NotFoundException('Node not found');
    }

    /** Шаг «По ключу» сработает, только если DPI Checker подключён и задан пользователь для ключей. */
    private async dpiReady() {
        const [connected, user] = await Promise.all([
            this.integrations.connected('dpi').catch(() => false),
            this.prisma.waveSetting.findUnique({ where: { key: DPI_KEY_USER } }),
        ]);
        const username = (user?.value as { username?: unknown } | null)?.username;
        return { connected, keyUser: typeof username === 'string' && !!username };
    }
}
