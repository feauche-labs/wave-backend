import { Prisma } from '@prisma/client';
import { isIP } from 'node:net';

import {
    ConflictException,
    Injectable,
    Logger,
    OnApplicationBootstrap,
    OnModuleDestroy,
} from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { TNodeIps } from '@libs/contracts/models/node-ips.schema';

import { errorText } from '../integrations/wave-dns.service';
import { DPI_FINISHED } from '../integrations/wave-dpi.logic';
import { DPI_KEY_USER, WaveDpiService } from '../integrations/wave-dpi.service';
import { WaveIntegrationsService } from '../integrations/wave-integrations.service';
import { briefOf, stepData } from '../monitor/wave-blocking.logic';
import { WaveIncidentNotifierService } from '../monitor/wave-incident-notifier.service';
import { IWaveIncident, WaveIncidentsService } from '../monitor/wave-incidents.service';
import { IWaveCheckBrief } from '../monitor/wave-monitor.messages';
import { checkableAddress } from '../nodes/wave-check-host';
import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { IWaveFailover, WaveNodeReserveService } from '../nodes/wave-node-reserve.service';
import { IWaveHostsApplied, WaveScenarioHostsService } from './wave-scenario-hosts.service';
import { WaveScenarioRunsService } from './wave-scenario-runs.service';
import { WaveScenarioSettingsService } from './wave-scenario-settings.service';
import {
    dpiState,
    dueAt,
    guardHolds,
    hasSteps,
    outcomeOf,
    ruleFor,
    touchesHosts,
} from './wave-scenarios.logic';
import {
    scenarioBrakeMessage,
    scenarioHostsMessage,
    scenarioRestoredMessage,
} from './wave-scenarios.messages';
import {
    IWaveRunRule,
    IWaveRunStep,
    IWaveScenarioSettings,
    TWaveRunStage,
    triggerOf,
} from './wave-scenarios.types';

/**
 * Wave: сценарии в работе — только в процессе планировщика (он один). Раз в 10 с: на каждое открытое событие ноды
 * (и его вид) — одна попытка по строке таблицы; ждёт «Ждать», потом шаги по порядку: защита Check-Host, проверка по
 * ключу (с ожиданием итога), резервный IP, хосты. Каждый шаг сразу пишется в попытку и в «Что происходило» события,
 * так что после перезапуска попытка продолжается с того же места. Событие закончилось — хосты возвращаются.
 */

const TICK_MS = 10_000;
/** Итог проверки по ключу ждём не дольше — потом делаем остальное. */
const DPI_WAIT_MS = 10 * 60_000;
const DPI_POLL_MS = 20_000;
/** Проверка по ключу этой ноды моложе — годится, новую не запускаем. */
const DPI_REUSE_MS = 30 * 60_000;
/** Проверка снаружи из события «не на связи» годится для защиты, если не старше. */
const GUARD_FRESH_MS = 5 * 60_000;
/** Адрес открывается по проверке не старше — переключать на резервный не нужно. */
const CHECK_FRESH_MS = 30 * 60_000;
/** Check-Host не проверил резервные адреса — повтор через 10 минут, всего до 6 раз. */
const RESERVE_RETRY_MS = 10 * 60_000;
const RESERVE_TRIES = 6;
/** Переключают вручную прямо сейчас — подождём минуту. */
const BUSY_RETRY_MS = 60_000;
/** «Отключать хосты не больше чем у 2 нод разом». */
const BRAKE_NODES = 2;
/** Сбой посреди шага — повтор через минуту, не больше стольких раз. */
const ERROR_RETRIES = 5;
const DAY_MS = 86_400_000;

type TRun = Prisma.WaveScenarioRunGetPayload<object>;
type TNext = { stage: TWaveRunStage; wait?: number };

const stepsOf = (run: TRun) =>
    (Array.isArray(run.steps) ? run.steps : []) as unknown as IWaveRunStep[];
const ruleOf = (run: TRun) => run.rule as unknown as IWaveRunRule;

/** Итог Check-Host для шага: итог, цифры главного порта, ответил ли SSH. */
const briefData = (brief: IWaveCheckBrief) => ({
    ...stepData(brief),
    ssh: brief.ports.find((port) => port.port === 22)?.verdict ?? null,
});

@Injectable()
export class WaveScenarioEngineService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveScenarioEngineService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private lastCleanup = 0;
    /** Попытки, которые сейчас идут в этом процессе. */
    private readonly busy = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly settings: WaveScenarioSettingsService,
        private readonly hosts: WaveScenarioHostsService,
        private readonly runs: WaveScenarioRunsService,
        private readonly incidents: WaveIncidentsService,
        private readonly checks: WaveNodeChecksService,
        private readonly reserve: WaveNodeReserveService,
        private readonly dpi: WaveDpiService,
        private readonly integrations: WaveIntegrationsService,
        private readonly notifier: WaveIncidentNotifierService,
    ) {}

    public onApplicationBootstrap(): void {
        // Попытки, прерванные перезапуском, продолжаются с того шага, где остановились.
        void this.prisma.waveScenarioRun
            .updateMany({ where: { status: 'running' }, data: { status: 'waiting' } })
            .catch((error: unknown) => this.logger.warn(`Scenario resume: ${String(error)}`));
        this.timer = setInterval(() => void this.tick(), TICK_MS);
        this.timer.unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    public async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            const settings = await this.settings.get();
            await this.plan(settings);
            await this.executeDue();
            await this.settle(settings);
            await this.hosts.retryOrphans();
            if (Date.now() - this.lastCleanup > DAY_MS) {
                this.lastCleanup = Date.now();
                await this.runs.cleanup();
            }
        } catch (error) {
            this.logger.warn(`Scenarios: ${errorText(error)}`);
        } finally {
            this.running = false;
        }
    }

    // ── Попытки по открытым событиям ────────────────────────────────────────────────

    /** На каждое открытое событие и его вид — одна попытка, если в строке что-то отмечено. */
    private async plan(settings: IWaveScenarioSettings): Promise<void> {
        const open = await this.prisma.waveNodeIncident.findMany({
            where: { status: 'open', kind: { not: 'wave' }, nodeUuid: { not: null } },
            select: {
                uuid: true,
                kind: true,
                nodeUuid: true,
                nodeName: true,
                openedAt: true,
                details: true,
            },
        });
        if (!open.length) return;
        const rules = await this.settings.nodeRules(settings);
        const existing = await this.prisma.waveScenarioRun.findMany({
            where: { incidentUuid: { in: open.map((incident) => incident.uuid) } },
            select: { uuid: true, incidentUuid: true, kind: true, status: true, stage: true },
        });
        for (const incident of open) {
            const trigger = triggerOf(incident.kind);
            const nodeUuid = incident.nodeUuid as string;
            const details = (incident.details ?? {}) as Record<string, unknown>;
            // «Вернуть сейчас» — сценарий не трогает эту ноду до конца события.
            if (!trigger || details.scenarioOff === true) continue;
            const mine = existing.filter((run) => run.incidentUuid === incident.uuid);
            if (mine.some((run) => run.kind === incident.kind)) continue;
            // Вид сменился («порт не отвечает» ↔ «блокировка»), а прежняя попытка ещё не начиналась — не к месту.
            for (const old of mine) {
                if (old.status !== 'waiting' || old.stage !== 'guard') continue;
                await this.prisma.waveScenarioRun.updateMany({
                    where: { uuid: old.uuid, status: 'waiting', stage: 'guard' },
                    data: { status: 'cancelled', finishedAt: new Date() },
                });
            }
            const rule = ruleFor(settings, rules.get(nodeUuid), trigger);
            if (!hasSteps(rule)) continue;
            const base = mine.length ? Date.now() : incident.openedAt.getTime();
            const last = await this.runs.lastRestored(nodeUuid, trigger);
            await this.runs.create({
                incidentUuid: incident.uuid,
                nodeUuid,
                nodeName: incident.nodeName ?? '—',
                kind: incident.kind,
                trigger,
                rule,
                dueAt: new Date(dueAt(base, rule.hold, last?.getTime() ?? null)),
            });
        }
    }

    private async executeDue(): Promise<void> {
        const due = await this.prisma.waveScenarioRun.findMany({
            where: { status: 'waiting', dueAt: { lte: new Date() } },
            orderBy: { dueAt: 'asc' },
            take: 20,
            select: { uuid: true },
        });
        for (const run of due) {
            if (this.busy.has(run.uuid)) continue;
            void this.execute(run.uuid);
        }
    }

    /** Попытка по шагам; ждать (итог проверки, повтор) — отложить и отпустить, продолжит следующий шаг монитора. */
    private async execute(uuid: string): Promise<void> {
        if (this.busy.has(uuid)) return;
        this.busy.add(uuid);
        try {
            const claimed = await this.prisma.waveScenarioRun.updateMany({
                where: { uuid, status: 'waiting', dueAt: { lte: new Date() } },
                data: { status: 'running' },
            });
            if (!claimed.count) return;
            const settings = await this.settings.get();
            for (let n = 0; n < 8; n++) {
                const run = await this.runs.get(uuid);
                if (!run) return;
                const incident = await this.incidents.get(run.incidentUuid);
                if (!incident || incident.status !== 'open') return await this.finish(uuid, true);
                const next = await this.advance(run, incident, settings);
                if (next.wait !== undefined) {
                    await this.runs.update(uuid, {
                        status: 'waiting',
                        stage: next.stage,
                        dueAt: new Date(Date.now() + next.wait),
                    });
                    return;
                }
                await this.runs.update(uuid, { stage: next.stage });
                if (next.stage === 'done') return await this.finish(uuid, false);
            }
        } catch (error) {
            this.logger.warn(`Scenario run ${uuid}: ${errorText(error)}`);
            await this.failed(uuid, error);
        } finally {
            this.busy.delete(uuid);
        }
    }

    private async advance(
        run: TRun,
        incident: IWaveIncident,
        settings: IWaveScenarioSettings,
    ): Promise<TNext> {
        switch (run.stage as TWaveRunStage) {
            case 'guard':
                await this.guard(run, incident);
                return { stage: 'dpi' };
            case 'dpi':
                return this.dpiStart(run, settings);
            case 'dpi_wait':
                return this.dpiWait(run);
            case 'reserve':
                return this.switchReserve(run, settings);
            case 'hosts':
                await this.changeHosts(run, incident, settings);
                return { stage: 'done' };
            default:
                return { stage: 'done' };
        }
    }

    /** Сбой посреди шага — повтор через минуту; после пяти — попытка закончена с ошибкой. */
    private async failed(uuid: string, error: unknown): Promise<void> {
        try {
            const run = await this.runs.get(uuid);
            if (!run || run.status !== 'running') return;
            if (run.attempts + 1 >= ERROR_RETRIES) {
                await this.note(run, {
                    step: 'check',
                    code: 'error',
                    tone: 'bad',
                    result: 'fail',
                    data: { why: errorText(error).slice(0, 200) },
                });
                await this.finish(uuid, false);
                return;
            }
            await this.runs.update(uuid, {
                status: 'waiting',
                dueAt: new Date(Date.now() + 60_000),
                attempts: { increment: 1 },
            });
        } catch (inner) {
            this.logger.warn(`Scenario run ${uuid} retry: ${errorText(inner)}`);
        }
    }

    /** Попытка закончена: итог по шагам; держит хосты — вернёт их, когда событие закончится. */
    private async finish(uuid: string, closed: boolean): Promise<void> {
        const run = await this.runs.get(uuid);
        if (!run) return;
        const steps = stepsOf(run);
        if (closed && !steps.some((step) => step.result)) {
            // Событие кончилось раньше, чем дошло до дела, — это не срабатывание.
            await this.runs.update(uuid, {
                status: 'cancelled',
                stage: 'done',
                finishedAt: new Date(),
            });
            return;
        }
        if (closed) await this.note(run, { step: 'check', code: 'closed', tone: 'info' });
        const holds = await this.hosts.holdsOf(uuid);
        const fresh = (await this.runs.get(uuid)) ?? run;
        await this.runs.update(uuid, {
            status: 'done',
            stage: 'done',
            outcome: outcomeOf(stepsOf(fresh)),
            finishedAt: new Date(),
            restore: holds.length ? 'held' : 'none',
        });
    }

    // ── Шаги ────────────────────────────────────────────────────────────────────────

    /**
     * «Сначала проверить». Нода не на связи и защита включена — порт из России открывается (хотя бы частично):
     * хосты не трогаем. У остальных событий Check-Host уже был — его итог пишем в попытку для журнала.
     */
    private async guard(run: TRun, incident: IWaveIncident): Promise<void> {
        const rule = ruleOf(run);
        const details = incident.details;
        if (run.trigger === 'node_down') {
            const outside = details.outside as IWaveCheckBrief | undefined;
            if (rule.guard && touchesHosts(rule)) {
                let brief =
                    outside && Date.now() - Date.parse(outside.at) <= GUARD_FRESH_MS
                        ? outside
                        : null;
                if (!brief) {
                    const node = await this.prisma.nodes.findUnique({
                        where: { uuid: run.nodeUuid },
                        select: { address: true },
                    });
                    if (node && checkableAddress(node.address)) {
                        const check = await this.checks
                            .run(run.nodeUuid, node.address, 'down')
                            .catch(() => null);
                        if (check && !check.error && check.verdict !== 'unknown')
                            brief = briefOf(check);
                    }
                }
                if (!brief)
                    await this.note(run, { step: 'check', code: 'guard_failed', tone: 'warn' });
                else if (guardHolds(brief.verdict))
                    await this.note(run, {
                        step: 'check',
                        code: 'guard_open',
                        tone: 'ok',
                        result: 'stop',
                        data: briefData(brief),
                    });
                else
                    await this.note(run, {
                        step: 'check',
                        code: 'guard_closed',
                        tone: 'bad',
                        data: briefData(brief),
                    });
                return;
            }
            if (outside)
                await this.note(run, {
                    step: 'check',
                    code: 'outside',
                    tone: 'info',
                    data: briefData(outside),
                });
            return;
        }
        const check = details.check as IWaveCheckBrief | undefined;
        if (check && run.trigger !== 'overload')
            await this.note(run, {
                step: 'check',
                code: 'opened',
                tone: run.trigger === 'online_drop' ? 'info' : 'bad',
                data: briefData(check),
            });
    }

    /**
     * Проверка по ключу (DPI Checker, платно). Свежая проверка этой ноды — без новой; не чаще раза в N часов и не
     * дороже X $ в сутки (по оценке до запуска). Ключ повтора — номер попытки: второй раз не спишет.
     */
    private async dpiStart(run: TRun, settings: IWaveScenarioSettings): Promise<TNext> {
        const rule = ruleOf(run);
        const after: TNext = { stage: 'reserve' };
        if (!rule.steps.dpi) return after;
        if (!(await this.integrations.connected('dpi'))) {
            await this.note(run, {
                step: 'dpi',
                code: 'not_connected',
                tone: 'warn',
                result: 'fail',
            });
            return after;
        }
        const now = Date.now();
        const gate = settings.dpi.gate;
        // Ключ берётся из подписки служебного пользователя — не указан, проверять нечем.
        const keyUser = await this.prisma.waveSetting.findUnique({ where: { key: DPI_KEY_USER } });
        const username = (keyUser?.value as { username?: unknown } | null)?.username;
        const hasKeyUser = typeof username === 'string' && !!username;
        const lastSwitch = (await this.reserve.record(run.nodeUuid)).lastSwitch?.at;
        const recent = await this.prisma.waveDpiCheck.findFirst({
            where: {
                nodeUuid: run.nodeUuid,
                mode: 'vpn',
                status: { not: 'cancelled' },
                createdAt: { gte: new Date(now - DPI_REUSE_MS) },
            },
            orderBy: { createdAt: 'desc' },
        });
        // Проверка до переключения адреса — про прежний адрес, не годится.
        if (recent && !(lastSwitch && Date.parse(lastSwitch) > recent.createdAt.getTime())) {
            await this.runs.update(run.uuid, { dpiCheckId: recent.checkId });
            await this.note(run, {
                step: 'dpi',
                code: 'reused',
                tone: 'info',
                data: { check: recent.checkId, at: recent.createdAt.toISOString() },
            });
            return gate ? { stage: 'dpi_wait' } : after;
        }
        if (!hasKeyUser) {
            await this.note(run, {
                step: 'dpi',
                code: 'no_key_user',
                tone: 'warn',
                result: 'fail',
            });
            return after;
        }
        const since = new Date(now - settings.dpi.everyHours * 3_600_000);
        const last = await this.prisma.waveDpiCheck.findFirst({
            where: { nodeUuid: run.nodeUuid, source: 'scenario', createdAt: { gte: since } },
            orderBy: { createdAt: 'desc' },
        });
        if (last) {
            await this.note(run, {
                step: 'dpi',
                code: 'too_soon',
                tone: 'warn',
                result: 'fail',
                data: { hours: settings.dpi.everyHours, at: last.createdAt.toISOString() },
            });
            return after;
        }
        const body = {
            nodeUuid: run.nodeUuid,
            mode: 'vpn' as const,
            popIds: [],
            location: 'russia' as const,
        };
        let estimate: Awaited<ReturnType<WaveDpiService['estimate']>>;
        try {
            estimate = await this.dpi.estimate(body);
        } catch (error) {
            await this.note(run, {
                step: 'dpi',
                code: 'not_started',
                tone: 'warn',
                result: 'fail',
                data: { why: errorText(error).slice(0, 300) },
            });
            return after;
        }
        const spent = await this.prisma.waveDpiCheck.aggregate({
            _sum: { cost: true },
            where: {
                source: 'scenario',
                status: { not: 'cancelled' },
                createdAt: { gte: new Date(now - DAY_MS) },
            },
        });
        const spentUsd = spent._sum.cost ?? 0;
        if (spentUsd + estimate.cost > settings.dpi.dailyUsd + 1e-9) {
            await this.note(run, {
                step: 'dpi',
                code: 'limit',
                tone: 'warn',
                result: 'fail',
                data: {
                    spent: Math.round(spentUsd * 10_000) / 10_000,
                    limit: settings.dpi.dailyUsd,
                    cost: estimate.cost,
                },
            });
            return after;
        }
        if (!estimate.affordable) {
            await this.note(run, {
                step: 'dpi',
                code: 'no_money',
                tone: 'warn',
                result: 'fail',
                data: { cost: estimate.cost, balance: estimate.balance },
            });
            return after;
        }
        let checkId: string;
        let cost: null | number;
        try {
            const check = await this.dpi.start(body, 'scenario', run.uuid);
            checkId = check.id;
            cost = check.cost ?? estimate.cost;
        } catch (error) {
            await this.note(run, {
                step: 'dpi',
                code: 'not_started',
                tone: 'bad',
                result: 'fail',
                data: { why: errorText(error).slice(0, 300) },
            });
            return after;
        }
        await this.runs.update(run.uuid, { dpiCheckId: checkId });
        await this.note(run, {
            step: 'dpi',
            code: 'started',
            tone: gate ? 'wait' : 'info',
            ...(gate ? {} : { result: 'ok' as const }),
            data: { check: checkId, cost, pops: estimate.pops },
        });
        await this.audit(
            'A scenario started a DPI check',
            run,
            `${run.nodeName} · ${cost ?? '?'} $`,
        );
        return gate ? { stage: 'dpi_wait', wait: DPI_POLL_MS } : after;
    }

    /** «Дождаться итога»: VPN по ключу открывается во всех точках — остальное не делаем. */
    private async dpiWait(run: TRun): Promise<TNext> {
        const after: TNext = { stage: 'reserve' };
        const row = run.dpiCheckId
            ? await this.prisma.waveDpiCheck.findUnique({ where: { checkId: run.dpiCheckId } })
            : null;
        if (!row) {
            await this.note(run, { step: 'dpi', code: 'no_result', tone: 'warn', result: 'fail' });
            return after;
        }
        if (DPI_FINISHED.has(row.status)) {
            const state = dpiState(row);
            const data = {
                check: row.checkId,
                success: row.success,
                known: Math.max(0, row.total - row.unknown),
            };
            if (state === 'works') {
                await this.note(run, {
                    step: 'dpi',
                    code: 'works',
                    tone: 'ok',
                    result: 'stop',
                    data,
                });
                return { stage: 'done' };
            }
            await this.note(run, {
                step: 'dpi',
                code: state,
                tone: state === 'blocked' ? 'bad' : 'warn',
                result: state === 'none' ? 'fail' : 'ok',
                data,
            });
            return after;
        }
        const started = stepsOf(run)
            .filter((step) => step.step === 'dpi')
            .at(-1)?.at;
        if (Date.now() - (started ? Date.parse(started) : run.updatedAt.getTime()) > DPI_WAIT_MS) {
            await this.note(run, {
                step: 'dpi',
                code: 'no_result',
                tone: 'warn',
                result: 'fail',
                data: { check: row.checkId },
            });
            return after;
        }
        return { stage: 'dpi_wait', wait: DPI_POLL_MS };
    }

    /**
     * Резервный IP — как прежнее «Переключать само»: резервные по порядку, первый, что открывается отовсюду. Адрес —
     * IP; не чаще раза в N часов (по любому переключению); адрес уже открывается — не нужно.
     */
    private async switchReserve(run: TRun, settings: IWaveScenarioSettings): Promise<TNext> {
        const after: TNext = { stage: 'hosts' };
        if (!ruleOf(run).steps.reserve) return after;
        const node = await this.prisma.nodes.findUnique({
            where: { uuid: run.nodeUuid },
            select: { address: true, ips: true },
        });
        if (!node) return after;
        if (isIP(node.address) === 0) {
            await this.note(run, { step: 'reserve', code: 'domain', tone: 'warn', result: 'fail' });
            return after;
        }
        const reserves = ((node.ips ?? []) as TNodeIps).filter((item) => item.status === 'RESERVE');
        if (!reserves.length) {
            await this.note(run, {
                step: 'reserve',
                code: 'no_reserves',
                tone: 'warn',
                result: 'fail',
            });
            return after;
        }
        const last = (await this.reserve.record(run.nodeUuid)).lastSwitch?.at;
        if (last && Date.now() - Date.parse(last) < settings.reserve.everyHours * 3_600_000) {
            await this.note(run, {
                step: 'reserve',
                code: 'too_soon',
                tone: 'warn',
                result: 'fail',
                data: { hours: settings.reserve.everyHours, at: last },
            });
            return after;
        }
        const latest = (await this.checks.latestGood(run.nodeUuid, [node.address])).get(
            node.address,
        );
        if (
            latest?.verdict === 'reachable' &&
            Date.now() - Date.parse(latest.at) <= CHECK_FRESH_MS
        ) {
            await this.note(run, {
                step: 'reserve',
                code: 'not_needed',
                tone: 'info',
                data: { at: latest.at },
            });
            return after;
        }
        let result: IWaveFailover;
        try {
            result = await this.reserve.failover(run.nodeUuid, { dns: settings.reserve.dns });
        } catch (error) {
            if (error instanceof ConflictException)
                return { stage: 'reserve', wait: BUSY_RETRY_MS };
            await this.note(run, {
                step: 'reserve',
                code: 'failed',
                tone: 'bad',
                result: 'fail',
                data: { why: errorText(error).slice(0, 200) },
            });
            return after;
        }
        if (result.switched) {
            await this.note(run, {
                step: 'reserve',
                code: 'switched',
                tone: 'ok',
                result: 'ok',
                data: {
                    from: result.from,
                    to: result.switched,
                    hosts: result.trace?.hostsChanged ?? null,
                    dns: result.trace?.dnsChanged ?? null,
                    bs: result.trace?.bsChanged ?? null,
                    server: result.trace?.server ?? null,
                },
            });
            return after;
        }
        if (result.reason === 'check_failed') {
            const tries = stepsOf(run).filter(
                (step) => step.step === 'reserve' && step.code === 'retry',
            ).length;
            if (tries < RESERVE_TRIES - 1) {
                await this.note(run, {
                    step: 'reserve',
                    code: 'retry',
                    tone: 'warn',
                    data: { try: tries + 1, of: RESERVE_TRIES },
                });
                return { stage: 'reserve', wait: RESERVE_RETRY_MS };
            }
        }
        await this.note(run, {
            step: 'reserve',
            code:
                result.reason === 'none_reachable' || result.reason === 'other_server'
                    ? result.reason
                    : 'not_switched',
            tone: 'bad',
            result: 'fail',
            data: { tried: result.tried.length, why: result.reason },
        });
        this.notifier.reserveFailed({
            nodeUuid: run.nodeUuid,
            nodeName: run.nodeName,
            address: node.address,
            reason: result.reason,
            tried: result.tried,
        });
        return after;
    }

    /** Хосты: отключить и/или поменять имя — только свои хосты ноды; что мешает — пишем, почему не трогали. */
    private async changeHosts(
        run: TRun,
        incident: IWaveIncident,
        settings: IWaveScenarioSettings,
    ): Promise<void> {
        const rule = ruleOf(run);
        const wanted = (['disable', 'rename'] as const).filter((step) => rule.steps[step]);
        if (!wanted.length) return;
        const steps = stepsOf(run);
        const reason = steps.some((step) => step.step === 'reserve' && step.code === 'switched')
            ? 'after_switch'
            : steps.some((step) => step.step === 'check' && step.code === 'guard_open')
              ? 'guard'
              : incident.details.scenarioOff === true
                ? 'off'
                : settings.skipWave && incident.waveUuid
                  ? 'wave'
                  : null;
        if (reason) {
            for (const step of wanted)
                await this.note(run, {
                    step,
                    code: reason,
                    tone: reason === 'wave' ? 'warn' : 'info',
                    ...(reason === 'wave' ? { result: 'fail' as const } : {}),
                });
            return;
        }
        let disabled: IWaveHostsApplied | null = null;
        let renamedHosts: IWaveHostsApplied | null = null;
        if (rule.steps.disable) {
            const result = await this.hosts.disable(
                run.uuid,
                run.nodeUuid,
                settings.brake ? BRAKE_NODES : null,
            );
            if ('braked' in result) {
                await this.note(run, {
                    step: 'disable',
                    code: 'brake',
                    tone: 'warn',
                    result: 'fail',
                    data: { nodes: result.braked },
                });
                this.notifier.scenario(
                    run.nodeUuid,
                    scenarioBrakeMessage(run.nodeName, result.braked),
                );
            } else {
                disabled = result;
                await this.note(run, this.hostsStep('disable', disabled));
            }
        }
        if (rule.steps.rename) {
            renamedHosts = await this.hosts.rename(run.uuid, run.nodeUuid, rule.name);
            await this.note(run, this.hostsStep('rename', renamedHosts));
        }
        if (disabled?.changed || renamedHosts?.changed) {
            this.notifier.scenario(
                run.nodeUuid,
                scenarioHostsMessage({
                    nodeName: run.nodeName,
                    disable: disabled,
                    rename: renamedHosts,
                    restore: settings.restore,
                }),
            );
            await this.audit(
                'A scenario changed node hosts',
                run,
                [
                    run.nodeName,
                    disabled?.changed ? `disabled ${disabled.changed}` : null,
                    renamedHosts?.changed ? `renamed ${renamedHosts.changed}` : null,
                ]
                    .filter(Boolean)
                    .join(' · '),
            );
        }
    }

    private hostsStep(
        step: 'disable' | 'rename',
        res: IWaveHostsApplied,
    ): Omit<IWaveRunStep, 'at'> {
        const data = {
            changed: res.changed,
            already: res.already,
            failed: res.failed,
            total: res.total,
            shared: res.shared.join(', ') || null,
            from: res.sample?.from ?? null,
            to: res.sample?.to ?? null,
        };
        if (!res.total) return { step, code: 'no_hosts', tone: 'warn', result: 'fail', data };
        if (res.failed && !res.changed && !res.already)
            return { step, code: 'failed', tone: 'bad', result: 'fail', data };
        if (res.failed) return { step, code: 'partial', tone: 'warn', result: 'partial', data };
        return { step, code: 'done', tone: 'ok', result: 'ok', data };
    }

    // ── Возврат ─────────────────────────────────────────────────────────────────────

    /** Событие закончилось: ждавшие срока — отменены, державшие хосты — возвращают как было. */
    private async settle(settings: IWaveScenarioSettings): Promise<void> {
        const [waiting, held] = await Promise.all([
            this.prisma.waveScenarioRun.findMany({
                where: { status: 'waiting' },
                select: { uuid: true, incidentUuid: true },
            }),
            this.prisma.waveScenarioRun.findMany({ where: { restore: 'held' } }),
        ]);
        const ids = [...new Set([...waiting, ...held].map((run) => run.incidentUuid))];
        if (!ids.length) return;
        const open = new Set(
            (
                await this.prisma.waveNodeIncident.findMany({
                    where: { uuid: { in: ids }, status: 'open' },
                    select: { uuid: true },
                })
            ).map((row) => row.uuid),
        );
        for (const run of waiting) {
            if (open.has(run.incidentUuid) || this.busy.has(run.uuid)) continue;
            const claimed = await this.prisma.waveScenarioRun.updateMany({
                where: { uuid: run.uuid, status: 'waiting' },
                data: { status: 'running' },
            });
            if (claimed.count) await this.finish(run.uuid, true);
        }
        for (const run of held) {
            if (open.has(run.incidentUuid) || this.busy.has(run.uuid)) continue;
            await this.restore(run, settings).catch((error: unknown) =>
                this.logger.warn(`Scenario restore ${run.uuid}: ${errorText(error)}`),
            );
        }
    }

    private async restore(run: TRun, settings: IWaveScenarioSettings): Promise<void> {
        if (!settings.restore) {
            await this.runs.update(run.uuid, { restore: 'kept' });
            await this.note(run, { step: 'restore', code: 'off', tone: 'warn' });
            return;
        }
        const res = await this.hosts.release(run.uuid, run.nodeUuid);
        await this.runs.update(run.uuid, { restore: 'restored', restoredAt: new Date() });
        await this.note(run, {
            step: 'restore',
            code: 'done',
            tone: res.failed ? 'warn' : 'ok',
            data: {
                enabled: res.enabled,
                renamed: res.renamed,
                held: res.held,
                failed: res.failed,
                manual: res.manual.join(', ') || null,
            },
        });
        if (res.enabled || res.renamed || res.manual.length) {
            this.notifier.scenario(
                run.nodeUuid,
                scenarioRestoredMessage({ nodeName: run.nodeName, by: null, ...res }),
                true,
            );
            await this.audit(
                'A scenario restored node hosts',
                run,
                `${run.nodeName} · enabled ${res.enabled} · renamed ${res.renamed}`,
            );
        }
    }

    // ── След ────────────────────────────────────────────────────────────────────────

    /** Шаг — в попытку и строкой в «Что происходило» события. */
    private async note(run: TRun, step: Omit<IWaveRunStep, 'at'>): Promise<void> {
        await this.runs.note(run, step);
    }

    private async audit(action: string, run: TRun, target: string): Promise<void> {
        await this.prisma.waveAuditLog
            .create({
                data: {
                    actorType: 'system',
                    actorName: null,
                    actorUuid: null,
                    action,
                    method: 'AUTO',
                    path: `/api/wave/scenarios/runs/${run.uuid}`,
                    target: target.slice(0, 300),
                    ip: null,
                    status: 200,
                    durationMs: 0,
                },
            })
            .catch((error: unknown) => this.logger.warn(`Audit: ${errorText(error)}`));
    }
}
