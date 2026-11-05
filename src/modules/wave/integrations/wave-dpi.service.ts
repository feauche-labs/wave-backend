import { randomUUID } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';

import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { PrismaService } from '@common/database/prisma.service';

import { SubscriptionService } from '@modules/subscription/subscription.service';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { maintenanceActive } from '../monitor/wave-monitor.types';
import { tl } from '../wave-language';
import { errorText } from './wave-dns.service';
import {
    asItems,
    asObject,
    DPI_FATAL,
    DPI_FINISHED,
    DPI_RUNNING,
    dpiVerdict,
    hostNodes,
    IDpiCheck,
    IKeyHost,
    isDpiLocation,
    maskKey,
    matchLinks,
    nodeKey,
    normalizeCheck,
    parsePrices,
    parseProbePrice,
    subnet24,
    TDpiLocation,
    toNumber,
} from './wave-dpi.logic';
import { dpiResultMessage } from './wave-dpi.messages';
import { WaveIntegrationsTelegramService } from './wave-integrations-telegram.service';
import { WaveProviderError } from './wave-integrations.errors';
import { WaveIntegrationsService } from './wave-integrations.service';
import { IWaveIntegrationSession } from './wave-integrations.types';

/**
 * Wave: DPI Checker — платные проверки нод из России (и других стран) по адресу или по ключу VLESS, цена до
 * запуска, отмена с возвратом, расписание, инструменты (реестр РКН, шумные соседи, зонд подсети). Проверки,
 * запущенные из панели, лежат в wave_dpi_checks: итог собирает планировщик в фоне, он же пишет его в событие
 * ноды и в Telegram. Ключ сервиса — в подключениях, в браузер не уходит.
 */

const PAGE = 100;
const SCHEDULE_KEY = 'dpi.schedule';
const KEY_USER = 'dpi.key-user';
const KEEP_DAYS = 180;
const DAY_MS = 86_400_000;

export interface IDpiSchedule {
    /** Чей ключ DPI Checker: подключили другой — расписание останавливается. */
    account: null | string;
    enabled: boolean;
    lastError: null | string;
    /** Раз во сколько минут. */
    minutes: number;
    nextAt: null | string;
    nodes: string[];
    /** Точки; пусто — «оптимальные» сервиса. */
    pops: number[];
}

const emptySchedule = (): IDpiSchedule => ({
    account: null,
    enabled: false,
    lastError: null,
    minutes: 360,
    nextAt: null,
    nodes: [],
    pops: [],
});

export interface IDpiPop {
    id: number;
    name: string;
    provider: string;
}

export interface IDpiRunBody {
    key?: string;
    location?: TDpiLocation;
    mode: 'ip' | 'vpn';
    nodeUuid: string;
    popIds: number[];
}

export type TDpiCheckView = IDpiCheck & {
    node: null | { name: string; uuid: string };
    /** Запущена из этой панели (вручную или по расписанию). */
    panel: null | 'manual' | 'schedule';
};

const popsOf = (raw: unknown): IDpiPop[] =>
    asItems(raw)
        .map((pop) => ({
            id: Number(pop.id),
            name: String(pop.name ?? pop.region ?? pop.city ?? pop.location ?? pop.id),
            provider: String(pop.operator ?? pop.provider ?? pop.isp ?? ''),
        }))
        .filter((pop) => Number.isInteger(pop.id));

const createdMs = (raw: Record<string, unknown>) =>
    Date.parse(String(raw.created_at ?? raw.createdAt ?? '')) || 0;

const idOf = (raw: Record<string, unknown>) => String(raw.id ?? raw.check_id ?? '');

const checkId = (id: string) => {
    if (!/^\d+$/.test(id))
        throw new BadRequestException(tl('Wrong check number.', 'Неверный номер проверки.'));
    return id;
};

@Injectable()
export class WaveDpiService {
    private readonly logger = new Logger(WaveDpiService.name);
    private cache: {
        account: string;
        at: number;
        data: { checks: TDpiCheckView[]; pops: IDpiPop[] };
    } | null = null;
    private balanceAt = 0;
    private extras: {
        account: string;
        at: number;
        optimal: number;
        prices: ReturnType<typeof parsePrices>;
        probe: ReturnType<typeof parseProbePrice>;
    } | null = null;
    private stats: { account: string; at: number; count: number; spent: number } | null = null;
    /** Подробности чужих (не из панели) готовых проверок — чтобы не просить их снова. */
    private readonly details = new Map<string, IDpiCheck>();
    /** Где в списке DPI Checker начинается последняя неполная страница — если он идёт от старых к новым. */
    private readonly checksTail = new Map<string, number>();
    private readonly resolved = new Map<string, { at: number; ips: string[] }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly moduleRef: ModuleRef,
        private readonly integrations: WaveIntegrationsService,
        private readonly incidents: WaveIncidentsService,
        private readonly monitorSettings: WaveMonitorSettingsService,
        private readonly telegram: WaveIntegrationsTelegramService,
    ) {}

    // ── Страница ────────────────────────────────────────────────────────────────────

    /** Всё для страницы: проверки (свои и с сайта / из бота), точки, баланс, цены, расписание, траты за 30 дней. */
    public async overview() {
        if (!(await this.integrations.connected('dpi'))) return null;
        const session = await this.integrations.session('dpi');
        const account = accountOf(session);
        let cache = this.cache;
        // Пока проверка идёт, список свежий каждые 5 секунд — иначе ход и итог появлялись с опозданием.
        const ttl = cache?.data.checks.some((check) => DPI_RUNNING.has(check.status))
            ? 5_000
            : 15_000;
        if (!cache || cache.account !== account || Date.now() - cache.at > ttl) {
            cache = { account, at: Date.now(), data: await this.load(session) };
            if (accountOf(await this.integrations.session('dpi')) !== account)
                throw new BadRequestException(changedText());
            this.cache = cache;
        }
        await this.freshBalance(session);
        const extras = await this.extrasFor(session);
        const stats = await this.statsFor(session).catch(() => null);
        return {
            ...cache.data,
            balance: (await this.integrations.status('dpi')).balance,
            prices: extras.prices,
            probePrice: extras.probe,
            optimal: extras.optimal,
            schedule: publicSchedule(await this.schedule()),
            month: stats ? { count: stats.count, spent: stats.spent } : null,
        };
    }

    /** Одна проверка — свежо у сервиса (окно итога обновляется каждые 5 секунд, пока она идёт). */
    public async detail(id: string): Promise<TDpiCheckView> {
        const session = await this.integrations.session('dpi');
        const raw = await this.request(session, `/checks/${checkId(id)}`);
        const check = normalizeCheck(asObject(raw.data ?? raw));
        const row = await this.prisma.waveDpiCheck.findUnique({ where: { checkId: id } });
        if (row && (await this.store(row, check))) await this.finish(row, check);
        return {
            ...check,
            node: row?.nodeUuid ? { uuid: row.nodeUuid, name: row.nodeName ?? '—' } : null,
            panel: row ? (row.source as 'manual' | 'schedule') : null,
        };
    }

    /** Точки страны проверки — для «Все» и «Выбрать вручную»; сколько в «оптимальном» наборе. */
    public async pops(location: TDpiLocation) {
        const session = await this.integrations.session('dpi');
        const [pops, optimal] = await Promise.all([
            this.request(session, `/pops?location=${location}&healthy=true`),
            this.request(session, `/pops/optimal?location=${location}`).catch(() => null),
        ]);
        return {
            pops: popsOf(pops),
            optimal: Array.isArray(optimal?.pop_ids) ? optimal.pop_ids.length : 10,
        };
    }

    // ── Запуск ──────────────────────────────────────────────────────────────────────

    /** Сколько спишут и хватит ли баланса — бесплатно, до запуска. */
    public async estimate(body: IDpiRunBody) {
        const session = await this.integrations.session('dpi');
        const { payload } = await this.payload(session, body);
        const raw = asObject(
            await this.request(session, '/checks/estimate', {
                method: 'POST',
                body: { check_type: body.mode, ...payload },
            }),
        );
        const cost = toNumber(raw.estimated_cost);
        if (cost === null)
            throw new BadRequestException(
                tl(
                    'DPI Checker did not name the price. Try later.',
                    'DPI Checker не назвал цену. Повторите позже.',
                ),
            );
        const balance = toNumber(raw.balance);
        if (balance !== null) await this.saveBalance(balance);
        return {
            cost,
            balance,
            affordable: raw.affordable === true || (balance !== null && balance >= cost),
            minutes: toNumber(raw.estimated_max_minutes),
            pops: toNumber(raw.pops) ?? payload.pop_ids.length,
        };
    }

    /**
     * Запуск — деньги списываются сразу. requestId — номер окна запуска: повторное нажатие (или повтор после сбоя
     * сети) не запустит вторую проверку, у DPI Checker тот же ключ повтора.
     */
    public async start(
        body: IDpiRunBody,
        source: 'manual' | 'schedule',
        requestId: string,
        captured?: IWaveIntegrationSession,
    ): Promise<TDpiCheckView> {
        const old = await this.prisma.waveDpiCheck.findUnique({ where: { requestId } });
        if (old) return this.view(old);
        const session = captured ?? (await this.integrations.session('dpi'));
        const { node, payload } = await this.payload(session, body);
        const raw = await this.request(session, body.mode === 'ip' ? '/checks/ip' : '/checks/vpn', {
            method: 'POST',
            body: payload,
            idempotency: requestId,
        });
        const answer = asObject(raw.data ?? raw);
        const check = normalizeCheck(answer);
        if (!check.id)
            throw new BadRequestException(
                tl(
                    'The service did not return the check number. Do not repeat the launch without looking at the history.',
                    'Сервис не вернул номер проверки. Не повторяйте запуск, не посмотрев историю.',
                ),
            );
        await this.saveBalance(answer.balance);
        const row = await this.prisma.waveDpiCheck.upsert({
            where: { checkId: check.id },
            create: {
                checkId: check.id,
                requestId,
                account: accountOf(session),
                nodeUuid: node.uuid,
                nodeName: node.name,
                mode: body.mode,
                location: payload.location,
                source,
                status: check.status,
                success: check.success,
                total: check.total,
                unknown: check.unknown,
                cost: check.cost,
                results: check.results as never,
            },
            update: { requestId },
        });
        // Новая проверка видна в обзоре сразу — и в плитке «За 30 дней» тоже (без пересчёта всего списка).
        this.cache = null;
        if (this.stats && this.stats.account === accountOf(session)) {
            this.stats.count += 1;
            this.stats.spent = Math.round((this.stats.spent + (check.cost ?? 0)) * 10_000) / 10_000;
        }
        if (source === 'manual')
            await this.note(node.uuid, {
                step: 'dpi_started',
                tone: 'info',
                data: {
                    check: check.id,
                    mode: body.mode,
                    pops: payload.pop_ids.length,
                    cost: check.cost ?? null,
                },
            });
        return this.view(row, check);
    }

    /** Отмена ещё не начатой проверки: сервис возвращает деньги целиком. */
    public async cancel(id: string) {
        const session = await this.integrations.session('dpi');
        const raw = asObject(
            await this.request(session, `/checks/${checkId(id)}`, { method: 'DELETE', session }),
        );
        await this.saveBalance(raw.balance);
        await this.prisma.waveDpiCheck.updateMany({
            where: { checkId: id },
            data: { status: 'cancelled', completedAt: new Date() },
        });
        this.cache = null;
        const refunded = toNumber(raw.refunded) ?? 0;
        // Отменённые в плитку «За 30 дней» не входят.
        if (this.stats && this.stats.account === accountOf(session)) {
            this.stats.count = Math.max(0, this.stats.count - 1);
            this.stats.spent = Math.max(
                0,
                Math.round((this.stats.spent - refunded) * 10_000) / 10_000,
            );
        }
        return { refunded };
    }

    // ── Инструменты ─────────────────────────────────────────────────────────────────

    /** Реестр РКН: есть ли адрес ноды или её подсеть в реестре блокировок. Бесплатно и сразу. */
    public async rkn(nodeUuid: string) {
        const session = await this.integrations.session('dpi');
        const node = await this.node(nodeUuid);
        const raw = await this.request(
            session,
            `/cheremsha?resource=${encodeURIComponent(node.address)}`,
        );
        const row = asItems(raw.results)[0];
        if (!row)
            throw new BadRequestException(
                tl(
                    'The registry did not answer for this address. Try later.',
                    'Реестр не ответил по этому адресу. Повторите позже.',
                ),
            );
        // «157.240.1.35 ∈ 157.240.0.0/16» — подсеть после знака.
        const subnet =
            typeof row.rkn_subnet_hit === 'string'
                ? (row.rkn_subnet_hit.split(' ∈ ')[1] ?? row.rkn_subnet_hit)
                : null;
        return {
            address: String(row.resource ?? node.address),
            blocked: row.blocked === true,
            subnet,
            domain: row.domain_hit === true,
            network:
                [row.asn_org, row.country]
                    .filter((value) => typeof value === 'string' && value)
                    .join(' · ') || null,
            refreshedAt: typeof raw.last_refresh === 'string' ? raw.last_refresh : null,
        };
    }

    /** Сколько бесплатных поисков соседей осталось на сегодня. */
    public async noisyQuota() {
        const session = await this.integrations.session('dpi');
        const quota = asObject(asObject(await this.request(session, '/quota')).noisy);
        return {
            left: toNumber(quota.remaining),
            limit: toNumber(quota.limit),
            unlimited: quota.unlimited === true,
        };
    }

    /** «Шумные соседи»: кто ещё в подсети /24 ноды и мешает. Бесплатно, 10 раз в сутки. */
    public async noisyStart(nodeUuid: string) {
        const session = await this.integrations.session('dpi');
        const node = await this.node(nodeUuid);
        const target = subnet24(node.address);
        if (!target)
            throw new BadRequestException(
                tl(
                    'Neighbours are searched by an IPv4 address — this node has another address.',
                    'Соседей ищут по адресу IPv4 — у этой ноды другой адрес.',
                ),
            );
        const raw = asObject(
            await this.request(session, '/checks/noisy', {
                method: 'POST',
                body: { target },
                session,
            }),
        );
        return { id: String(raw.scan_id ?? ''), status: String(raw.status ?? 'pending') };
    }

    public async noisy(id: string) {
        const session = await this.integrations.session('dpi');
        const raw = asObject(await this.request(session, `/checks/noisy/${checkId(id)}`));
        const analysis = asObject(raw.analysis);
        const hosts = (value: unknown) =>
            asItems(value).map((item) => ({
                ip: String(item.ip ?? ''),
                domain: String(item.domain ?? ''),
                note: String(item.pattern ?? ''),
            }));
        return {
            id,
            status: String(raw.status ?? 'pending'),
            cidr: typeof raw.cidr === 'string' ? raw.cidr : null,
            count: toNumber(raw.result_count) ?? 0,
            bad: hosts(analysis.bad_ru),
            foreign: hosts(analysis.bad_foreign),
            vpn: hosts(analysis.vpn_like),
            groups: asItems(analysis.grouped).map((group) => ({
                label: String(group.label ?? ''),
                count: toNumber(group.count) ?? 0,
            })),
        };
    }

    /** Зонд подсети /24: заблокирована вся подсеть или только адрес ноды. Платно: фикс сразу, трафик по итогу. */
    public async probeStart(nodeUuid: string, requestId: string) {
        const session = await this.integrations.session('dpi');
        const node = await this.node(nodeUuid);
        const raw = asObject(
            await this.request(session, '/checks/probe', {
                method: 'POST',
                body: { target: node.address },
                idempotency: requestId,
                session,
            }),
        );
        await this.saveBalance(raw.balance);
        return { id: String(raw.scan_id ?? ''), status: String(raw.status ?? 'pending') };
    }

    public async probe(id: string) {
        const session = await this.integrations.session('dpi');
        const raw = asObject(await this.request(session, `/checks/probe/${checkId(id)}`));
        const assessment = asObject(asObject(raw.results).assessment);
        return {
            id,
            status: String(raw.status ?? 'pending'),
            cidr: typeof raw.cidr === 'string' ? raw.cidr : null,
            verdict: typeof raw.verdict === 'string' ? raw.verdict : null,
            blocked: toNumber(raw.blocked_ips),
            tested: toNumber(raw.tested_ips),
            // Суммы приходят то строкой, то числом.
            cost: (toNumber(raw.fixed_cost) ?? 0) + (toNumber(raw.traffic_cost) ?? 0),
            ips: asItems(assessment.per_ip).map((item) => ({
                ip: String(item.ip ?? ''),
                domain: String(item.domain ?? ''),
                open: toNumber(item.pops_green) ?? 0,
                closed: toNumber(item.pops_red) ?? 0,
                total: toNumber(item.pops_total) ?? 0,
            })),
            error: typeof raw.error === 'string' && raw.error ? raw.error : null,
        };
    }

    // ── Расписание ──────────────────────────────────────────────────────────────────

    public async schedule(): Promise<IDpiSchedule> {
        return { ...emptySchedule(), ...asObject(await this.read(SCHEDULE_KEY)) } as IDpiSchedule;
    }

    /** Расписание — только по IP и в России (дешевле всего); ноды на обслуживании пропускаются. */
    public async setSchedule(value: {
        enabled: boolean;
        minutes: number;
        nodes: string[];
        pops: number[];
    }): Promise<Omit<IDpiSchedule, 'account'>> {
        const nodes = [...new Set(value.nodes)];
        if (value.enabled) {
            const known = await this.prisma.nodes.count({ where: { uuid: { in: nodes } } });
            if (!nodes.length || known !== nodes.length)
                throw new BadRequestException(
                    tl('Choose existing nodes.', 'Выберите существующие ноды.'),
                );
        }
        const session = await this.integrations.session('dpi');
        const next: IDpiSchedule = {
            account: accountOf(session),
            enabled: value.enabled,
            minutes: value.minutes,
            nodes,
            pops: [...new Set(value.pops)],
            nextAt: value.enabled
                ? new Date(Date.now() + value.minutes * 60_000).toISOString()
                : null,
            lastError: null,
        };
        await this.write(SCHEDULE_KEY, next);
        return publicSchedule(next);
    }

    /** DPI Checker отключили — расписание останавливается сразу (и не стреляет при повторном подключении). */
    public async stopSchedule(): Promise<void> {
        const schedule = await this.schedule();
        if (!schedule.enabled) return;
        await this.write(SCHEDULE_KEY, {
            ...schedule,
            enabled: false,
            nextAt: null,
            lastError: tl(
                'DPI Checker was disconnected — the schedule is off.',
                'DPI Checker отключили — расписание выключено.',
            ),
        });
    }

    // ── Ключ VLESS из подписки служебного пользователя ──────────────────────────────

    /** Что с ключами по нодам: какой хост возьмётся или почему ключа нет. */
    public async keyUser() {
        const username = await this.keyUsername();
        if (!username) return { username: null, error: null, nodes: [] };
        const nodes = await this.prisma.nodes.findMany({
            where: { isDisabled: false },
            select: { uuid: true, name: true },
            orderBy: { viewPosition: 'asc' },
        });
        try {
            const { hosts, links } = await this.keySource(username);
            return {
                username,
                error: null,
                nodes: nodes.map((node) => {
                    const key = nodeKey(node.uuid, hosts, links, username);
                    return {
                        uuid: node.uuid,
                        name: node.name,
                        host: key.ok ? key.host.name : null,
                        reason: key.ok ? null : key.reason,
                        ipOnly: !key.ok && key.ipOnly === true,
                    };
                }),
            };
        } catch (error) {
            return { username, error: errorText(error), nodes: [] };
        }
    }

    /** null — ключ снова вставлять вручную. */
    public async setKeyUser(username: null | string) {
        await this.write(KEY_USER, { username });
        return this.keyUser();
    }

    /** Какой ключ возьмётся для ноды — для окна проверки; сам ключ в браузер не уходит, только маска. */
    public async keyPreview(nodeUuid: string) {
        const key = await this.keyFor(nodeUuid);
        return {
            username: key.username,
            host: key.host.name,
            address: key.host.address,
            port: key.host.port,
            shared: key.shared,
            preview: maskKey(key.link),
        };
    }

    // ── Фон (планировщик) ───────────────────────────────────────────────────────────

    /**
     * Итоги идущих проверок из панели — раз в полминуты, по пять за раз (у DPI Checker не больше 120 запросов в
     * минуту). Готово — строка в событии ноды и сообщение в Telegram.
     */
    public async collect(): Promise<void> {
        if (!(await this.integrations.connected('dpi'))) return;
        const session = await this.integrations.session('dpi');
        const rows = await this.prisma.waveDpiCheck.findMany({
            where: { account: accountOf(session), status: { in: [...DPI_RUNNING] } },
            orderBy: { updatedAt: 'asc' },
            take: 5,
        });
        for (const row of rows) {
            try {
                const raw = await this.request(session, `/checks/${row.checkId}`);
                const check = normalizeCheck(asObject(raw.data ?? raw));
                if (await this.store(row, check)) await this.finish(row, check);
            } catch (error) {
                // Проверки нет у сервиса (удалили, другой аккаунт) — не спрашиваем бесконечно.
                if (error instanceof WaveProviderError && error.providerStatus === 404) {
                    await this.prisma.waveDpiCheck.update({
                        where: { checkId: row.checkId },
                        data: { status: 'failed', completedAt: new Date() },
                    });
                } else {
                    this.logger.warn(`DPI collect ${row.checkId}: ${errorText(error)}`);
                    await this.prisma.waveDpiCheck.update({
                        where: { checkId: row.checkId },
                        data: { updatedAt: new Date() },
                    });
                }
            }
        }
    }

    /**
     * Запуски по расписанию. Не вышло для одной ноды — остальные всё равно проверяются, причина остаётся в
     * расписании. Останавливается оно только когда повторять бессмысленно: нет денег, неверный ключ и т. п.
     */
    public async runSchedule(): Promise<{ failed: string[]; started: number } | null> {
        if (!(await this.integrations.connected('dpi'))) return null;
        const session = await this.integrations.session('dpi');
        const schedule = await this.schedule();
        if (!schedule.enabled || !schedule.nextAt || Date.parse(schedule.nextAt) > Date.now())
            return null;
        if (schedule.account !== accountOf(session)) {
            await this.write(SCHEDULE_KEY, {
                ...schedule,
                enabled: false,
                nextAt: null,
                lastError: tl(
                    'The DPI Checker key has changed — set up the schedule again.',
                    'Ключ DPI Checker сменился — настройте расписание заново.',
                ),
            });
            return null;
        }
        await this.write(SCHEDULE_KEY, {
            ...schedule,
            nextAt: new Date(Date.now() + schedule.minutes * 60_000).toISOString(),
        });
        const maintenance = await this.monitorSettings.maintenance();
        const nodes = await this.prisma.nodes.findMany({
            where: { uuid: { in: schedule.nodes } },
            select: { uuid: true, name: true, isDisabled: true },
        });
        const failed: string[] = [];
        let fatal: null | string = null;
        let started = 0;
        for (const node of nodes) {
            // Платная проверка выключенной ноды или ноды на обслуживании ничего не скажет — пропускаем.
            if (node.isDisabled || maintenanceActive(maintenance.get(node.uuid), Date.now()))
                continue;
            const current = await this.schedule();
            if (!current.enabled) break;
            // Ноду убрали из расписания, пока шёл обход, — платить за неё не нужно.
            if (!current.nodes.includes(node.uuid)) continue;
            try {
                await this.start(
                    { nodeUuid: node.uuid, mode: 'ip', popIds: schedule.pops, location: 'russia' },
                    'schedule',
                    randomUUID(),
                    session,
                );
                started++;
            } catch (error) {
                failed.push(`${node.name}: ${errorText(error)}`);
                if (error instanceof WaveProviderError && DPI_FATAL.has(error.providerCode ?? '')) {
                    fatal = errorText(error);
                    break;
                }
            }
        }
        const current = await this.schedule();
        await this.write(SCHEDULE_KEY, {
            ...current,
            ...(fatal ? { enabled: false, nextAt: null } : {}),
            lastError: fatal
                ? tl(`The schedule is stopped: ${fatal}`, `Расписание остановлено: ${fatal}`)
                : failed.length
                  ? tl(
                        `The last run did not cover all nodes. ${failed.join('; ')}`,
                        `Последний запуск — не для всех нод. ${failed.join('; ')}`,
                    )
                  : null,
        });
        return { started, failed };
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveDpiCheck.deleteMany({
            where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * DAY_MS) } },
        });
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private request(
        session: IWaveIntegrationSession,
        path: string,
        options: {
            body?: unknown;
            idempotency?: string;
            method?: 'DELETE' | 'GET' | 'POST';
            session?: IWaveIntegrationSession;
        } = {},
    ) {
        return this.integrations.request('dpi', path, {
            ...options,
            session: options.session ?? session,
        });
    }

    /** Свои проверки — с узлом и итогом из базы; чужие (с сайта, из бота) — как отдаёт сервис. */
    private async load(session: IWaveIntegrationSession) {
        const [items, pops] = await Promise.all([
            this.recentChecks(session),
            this.request(session, '/pops?location=russia&healthy=true'),
        ]);
        const ids = items.map(idOf).filter(Boolean);
        const rows = await this.prisma.waveDpiCheck.findMany({ where: { checkId: { in: ids } } });
        const own = new Map(rows.map((row) => [row.checkId, row]));
        let live = 0;
        // Подробности готовых проверок (с сайта, из бота) — не больше 10 запросов за раз: остальные дочитаются при
        // следующих обновлениях страницы. Иначе после перезапуска первый обзор шёл десятки секунд и упирался в лимит.
        let fetched = 0;
        const checks: TDpiCheckView[] = [];
        for (const raw of items) {
            const id = idOf(raw);
            const row = own.get(id);
            let check = normalizeCheck(raw);
            const running = DPI_RUNNING.has(check.status);
            if (
                row &&
                !running &&
                DPI_FINISHED.has(row.status) &&
                Array.isArray(row.results) &&
                row.results.length
            ) {
                // Итог своей проверки уже собран — из базы.
                check = { ...check, ...this.fromRow(row) };
            } else if (
                /^\d+$/.test(id) &&
                ((running && live++ < 5) ||
                    (!running &&
                        check.status === 'completed' &&
                        !check.results.length &&
                        (this.details.has(`${accountOf(session)}:${id}`) || fetched++ < 10)))
            ) {
                const cached = running
                    ? undefined
                    : this.details.get(`${accountOf(session)}:${id}`);
                if (cached) check = cached;
                else {
                    try {
                        const full = await this.request(session, `/checks/${id}`);
                        check = normalizeCheck({ ...raw, ...asObject(full.data ?? full) });
                        if (check.status === 'completed')
                            this.details.set(`${accountOf(session)}:${id}`, check);
                    } catch {
                        // Подробности не пришли — покажем, что есть в списке.
                    }
                }
                if (row && (await this.store(row, check))) await this.finish(row, check);
            }
            checks.push({
                ...check,
                node: row?.nodeUuid ? { uuid: row.nodeUuid, name: row.nodeName ?? '—' } : null,
                panel: row ? (row.source as 'manual' | 'schedule') : null,
            });
        }
        if (this.details.size > 500) this.details.clear();
        return { checks, pops: popsOf(pops) };
    }

    /**
     * Последние 100 проверок, свежие первыми. Порядок списка DPI Checker не описывает: если он идёт от старых к новым,
     * свежие лежат в конце — дочитываем до конца (с запомненного места, не больше 20 страниц за раз).
     */
    private async recentChecks(session: IWaveIntegrationSession) {
        const page = async (offset: number) =>
            asItems(
                await this.request(session, `/checks?kind=check&limit=${PAGE}&offset=${offset}`),
            );
        const newest = (items: Record<string, unknown>[]) =>
            items.sort((a, b) => createdMs(b) - createdMs(a));
        const first = await page(0);
        if (first.length < PAGE || createdMs(first[0] ?? {}) >= createdMs(first[PAGE - 1] ?? {}))
            return newest(first);
        const account = accountOf(session);
        let offset = this.checksTail.get(account) ?? PAGE;
        let last = offset === PAGE ? first : await page(offset - PAGE);
        if (last.length < PAGE) [offset, last] = [PAGE, first];
        for (let n = 0; n < 20; n++) {
            const next = await page(offset);
            if (next.length < PAGE) {
                last = [...last, ...next];
                break;
            }
            [last, offset] = [next, offset + PAGE];
        }
        this.checksTail.set(account, offset);
        return newest(last.slice(-PAGE));
    }

    /** Сколько проверок за 30 дней и сколько на них ушло — по всему списку сервиса (до 2000), раз в 10 минут. */
    private async statsFor(session: IWaveIntegrationSession) {
        const account = accountOf(session);
        if (this.stats && this.stats.account === account && Date.now() - this.stats.at < 600_000)
            return this.stats;
        const since = Date.now() - 30 * DAY_MS;
        let count = 0;
        let spent = 0;
        for (let offset = 0; offset < 20 * PAGE; offset += PAGE) {
            const items = asItems(
                await this.request(session, `/checks?kind=check&limit=${PAGE}&offset=${offset}`),
            );
            for (const raw of items) {
                if (createdMs(raw) < since || raw.status === 'cancelled') continue;
                count++;
                spent += toNumber(raw.usd_cost ?? raw.estimated_cost) ?? 0;
            }
            if (items.length < PAGE) break;
        }
        this.stats = { account, at: Date.now(), count, spent: Math.round(spent * 10_000) / 10_000 };
        return this.stats;
    }

    /** Баланс из профиля — не чаще раза в минуту; запуск и отмена присылают его сами. */
    private async freshBalance(session: IWaveIntegrationSession) {
        if (Date.now() - this.balanceAt < 60_000) return;
        this.balanceAt = Date.now();
        try {
            const data = await this.request(session, '/profile');
            await this.saveBalance(asObject(data.data ?? data).balance);
        } catch {
            // Баланс не обновился — покажем прежний.
        }
    }

    private async saveBalance(raw: unknown) {
        const value = toNumber(raw);
        if (value !== null && value >= 0) await this.integrations.setBalance('dpi', String(value));
    }

    /** Тарифы и размер «оптимального» набора точек — раз в 10 минут: меняются редко. */
    private async extrasFor(session: IWaveIntegrationSession) {
        const account = accountOf(session);
        if (this.extras && this.extras.account === account && Date.now() - this.extras.at < 600_000)
            return this.extras;
        const [tariffs, optimal] = await Promise.all([
            this.request(session, '/tariffs').catch(() => null),
            this.request(session, '/pops/optimal?location=russia').catch(() => null),
        ]);
        this.extras = {
            account,
            at: Date.now(),
            prices: parsePrices(tariffs),
            probe: parseProbePrice(tariffs),
            optimal: Array.isArray(optimal?.pop_ids) ? optimal.pop_ids.length : 10,
        };
        return this.extras;
    }

    /** Тело запуска и оценки: адрес ноды (IP) или ключ (VLESS), точки — выбранные или «оптимальные» сервиса. */
    private async payload(session: IWaveIntegrationSession, body: IDpiRunBody) {
        const location = body.location ?? 'russia';
        if (!isDpiLocation(location))
            throw new BadRequestException(tl('Unknown country.', 'Неизвестная страна проверки.'));
        const node = await this.node(body.nodeUuid);
        let pops = body.popIds;
        if (!pops.length) {
            const optimal = await this.request(session, `/pops/optimal?location=${location}`);
            pops = Array.isArray(optimal.pop_ids)
                ? optimal.pop_ids.map(Number)
                : asItems(optimal).map((pop) => Number(pop.id));
        }
        if (!pops.length)
            throw new BadRequestException(
                tl('No check points available.', 'Нет доступных точек проверки.'),
            );
        // Ключ не вставлен — берётся из подписки служебного пользователя.
        const key =
            body.mode === 'vpn' ? body.key?.trim() || (await this.keyFor(node.uuid)).link : null;
        if (body.mode === 'vpn' && !key?.startsWith('vless://'))
            throw new BadRequestException(
                tl(
                    'For a VPN check paste a VLESS key.',
                    'Для проверки по ключу вставьте ключ VLESS.',
                ),
            );
        return {
            node,
            payload: {
                location,
                pop_ids: pops,
                ...(body.mode === 'ip' ? { resources: [node.address] } : { keys: [key] }),
            },
        };
    }

    private async node(uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true, name: true, address: true },
        });
        if (!node) throw new BadRequestException(tl('Node not found.', 'Нода не найдена.'));
        return node;
    }

    /**
     * Обновить строку своей проверки; вернёт true, если она только что закончилась именно здесь. Итог могут заметить
     * сразу страница и планировщик — сообщает о нём тот, кто первым его записал (одно сообщение, а не два).
     */
    private async store(row: { checkId: string }, check: IDpiCheck): Promise<boolean> {
        const data = {
            status: check.status,
            success: check.success,
            total: check.total,
            unknown: check.unknown,
            cost: check.cost,
            results: check.results as never,
        };
        if (!DPI_FINISHED.has(check.status)) {
            await this.prisma.waveDpiCheck.updateMany({
                where: { checkId: row.checkId, status: { notIn: [...DPI_FINISHED] } },
                data,
            });
            return false;
        }
        const won = await this.prisma.waveDpiCheck.updateMany({
            where: { checkId: row.checkId, status: { notIn: [...DPI_FINISHED] } },
            data: {
                ...data,
                completedAt: check.completedAt ? new Date(check.completedAt) : new Date(),
            },
        });
        return won.count === 1;
    }

    /** Итог готов — строка в незакрытом событии ноды и сообщение в Telegram (раздел «Интеграции»). */
    private async finish(
        row: {
            checkId: string;
            location: string;
            mode: string;
            nodeName: null | string;
            nodeUuid: null | string;
            source: string;
        },
        check: IDpiCheck,
    ) {
        const verdict = dpiVerdict(check);
        if (row.nodeUuid)
            await this.note(row.nodeUuid, {
                step: 'dpi_result',
                tone: verdict.level === 'bad' ? 'bad' : verdict.level === 'good' ? 'good' : 'warn',
                data: {
                    check: row.checkId,
                    verdict: verdict.text,
                    mode: row.mode,
                    source: row.source,
                },
            });
        if (this.telegram.isOn('wave.dpi_result')) {
            this.telegram.enqueue(async () => {
                await this.telegram.send(
                    dpiResultMessage({
                        nodeName: row.nodeName,
                        mode: row.mode,
                        location: row.location,
                        source: row.source,
                        verdict,
                        cost: check.cost,
                        points: check.results,
                    }),
                    { silent: verdict.level === 'good' },
                );
            });
        }
    }

    private async note(
        nodeUuid: string,
        step: {
            data?: Record<string, null | number | string>;
            step: string;
            tone: 'bad' | 'good' | 'info' | 'warn';
        },
    ) {
        try {
            const open = (await this.incidents.listOpen()).filter(
                (incident) => incident.nodeUuid === nodeUuid && incident.kind !== 'wave',
            );
            for (const incident of open)
                await this.incidents.appendStep(incident.uuid, {
                    at: new Date().toISOString(),
                    ...step,
                });
        } catch (error) {
            this.logger.warn(`DPI note: ${errorText(error)}`);
        }
    }

    private fromRow(row: {
        cost: null | number;
        results: unknown;
        status: string;
        success: null | number;
        total: number;
        unknown: number;
    }): Partial<IDpiCheck> {
        return {
            status: row.status,
            success: row.success,
            total: row.total,
            unknown: row.unknown,
            cost: row.cost,
            results: (Array.isArray(row.results) ? row.results : []) as IDpiCheck['results'],
        };
    }

    private view(
        row: {
            checkId: string;
            completedAt: Date | null;
            cost: null | number;
            createdAt: Date;
            location: string;
            mode: string;
            nodeName: null | string;
            nodeUuid: null | string;
            results: unknown;
            source: string;
            status: string;
            success: null | number;
            total: number;
            unknown: number;
        },
        check?: IDpiCheck,
    ): TDpiCheckView {
        return {
            id: row.checkId,
            mode: row.mode,
            status: check?.status ?? row.status,
            createdAt: check?.createdAt || row.createdAt.toISOString(),
            completedAt: row.completedAt?.toISOString() ?? null,
            cost: check?.cost ?? row.cost,
            refunded: (check?.status ?? row.status) === 'cancelled',
            total: check?.total ?? row.total,
            success: check?.success ?? row.success,
            unknown: check?.unknown ?? row.unknown,
            progress: check?.progress ?? null,
            source: 'panel',
            location: row.location,
            results:
                check?.results ??
                ((Array.isArray(row.results) ? row.results : []) as IDpiCheck['results']),
            node: row.nodeUuid ? { uuid: row.nodeUuid, name: row.nodeName ?? '—' } : null,
            panel: row.source as 'manual' | 'schedule',
        };
    }

    private async keyUsername(): Promise<null | string> {
        const saved = asObject(await this.read(KEY_USER));
        return typeof saved.username === 'string' && saved.username ? saved.username : null;
    }

    /** Ключ VLESS ноды из подписки служебного пользователя — заново перед каждой проверкой. */
    private async keyFor(nodeUuid: string) {
        const username = await this.keyUsername();
        if (!username)
            throw new BadRequestException(
                tl(
                    'Paste a VLESS key or choose the user for keys in the DPI Checker connection.',
                    'Вставьте ключ VLESS или укажите пользователя для ключей в подключении DPI Checker.',
                ),
            );
        const { hosts, links } = await this.keySource(username);
        const key = nodeKey(nodeUuid, hosts, links, username);
        if (!key.ok) throw new BadRequestException(key.reason);
        return { username, ...key };
    }

    /** Ссылки подписки пользователя (как их получит клиент) и хосты с их нодами. */
    private async keySource(username: string) {
        const user = await this.prisma.users.findUnique({
            where: { username },
            select: { id: true, status: true },
        });
        if (!user)
            throw new BadRequestException(
                tl(
                    `There is no user «${username}» in the panel.`,
                    `Пользователя «${username}» нет в панели.`,
                ),
            );
        if (user.status !== 'ACTIVE')
            throw new BadRequestException(
                tl(
                    `User «${username}» is not active (expired, disabled or out of traffic) — the keys will not connect.`,
                    `Пользователь «${username}» не активен (истёк срок, отключён или кончился трафик) — его ключи не подключатся.`,
                ),
            );
        const subscription = this.moduleRef.get(SubscriptionService, { strict: false });
        const result = await subscription.getConnectionKeysByUserId(Number(user.id));
        if (!result.isOk)
            throw new BadRequestException(
                tl(
                    'The panel did not build the user keys.',
                    'Панель не собрала ключи пользователя.',
                ),
            );
        const [rows, nodes] = await Promise.all([
            this.prisma.hosts.findMany({
                select: {
                    uuid: true,
                    remark: true,
                    address: true,
                    port: true,
                    isDisabled: true,
                    nodes: { select: { nodeUuid: true } },
                    configProfileInbounds: {
                        select: {
                            type: true,
                            configProfileInboundsToNodes: { select: { nodeUuid: true } },
                        },
                    },
                },
                orderBy: { viewPosition: 'asc' },
            }),
            this.prisma.nodes.findMany({ select: { uuid: true, address: true } }),
        ]);
        const hosts: IKeyHost[] = [];
        for (const row of rows) {
            hosts.push({
                uuid: row.uuid,
                name: row.remark,
                address: row.address,
                port: row.port,
                disabled: row.isDisabled,
                protocol: (row.configProfileInbounds?.type ?? 'vless').toLowerCase(),
                nodeUuids: hostNodes({
                    addresses: [row.address, ...(await this.resolve(row.address))],
                    explicit: row.nodes.map((link) => link.nodeUuid),
                    nodes,
                    serving:
                        row.configProfileInbounds?.configProfileInboundsToNodes.map(
                            (link) => link.nodeUuid,
                        ) ?? [],
                }),
            });
        }
        return { hosts, links: matchLinks(hosts, result.response.enabledKeys) };
    }

    /** IP домена хоста — чтобы узнать, на какую ноду он ведёт; кэш 10 минут, ошибка — пусто. */
    private async resolve(address: string): Promise<string[]> {
        const host = address.trim().toLowerCase();
        if (!host || isIP(host)) return [];
        const cached = this.resolved.get(host);
        if (cached && Date.now() - cached.at < 600_000) return cached.ips;
        const lookup = async (kind: 4 | 6) =>
            Promise.race([
                kind === 4 ? dnsPromises.resolve4(host) : dnsPromises.resolve6(host),
                new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 3_000)),
            ]).catch(() => [] as string[]);
        const ips = [...(await lookup(4)), ...(await lookup(6))];
        this.resolved.set(host, { at: Date.now(), ips });
        if (this.resolved.size > 500) this.resolved.clear();
        return ips;
    }

    private async read(key: string): Promise<unknown> {
        return (await this.prisma.waveSetting.findUnique({ where: { key } }))?.value ?? null;
    }

    private async write(key: string, value: unknown): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value: value as never },
            update: { value: value as never },
        });
    }
}

const accountOf = (session: IWaveIntegrationSession) => session.identity.slice(0, 16);

/** Расписание для браузера — без отпечатка ключа (он нужен только серверу). */
const publicSchedule = ({ account: _account, ...rest }: IDpiSchedule) => rest;

const changedText = () =>
    tl(
        'The connection has changed. Refresh the page.',
        'Подключение изменилось. Обновите страницу.',
    );
