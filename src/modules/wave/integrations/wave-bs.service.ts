import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { tl } from '../wave-language';
import { WaveBsError } from './wave-bs.errors';
import {
    accountOf,
    asObject,
    bsVerdict,
    cleanHost,
    IBsAccount,
    IBsConnection,
    IBsProbeBody,
    IBsRow,
    inboundNames,
    parseProbe,
    primaryConnection,
    probeBody,
    TBsUnit,
    unitsOf,
} from './wave-bs.logic';
import { errorText } from './wave-dns.service';
import { readLimited, WaveIntegrationsService } from './wave-integrations.service';
import { IWaveIntegrationSession } from './wave-integrations.types';

/**
 * Wave: BS Checker — проходит ли нода белые списки мобильных операторов (проверка с базовых станций). Цена — до
 * запуска и бесплатно; запустить можно только рассчитанное (номер расчёта — ключ повтора платного запроса: обрыв
 * связи и повтор не спишут кредиты второй раз). Проверки из панели лежат в wave_bs_runs, итог проверки ноды — строкой
 * в её открытом событии. Транспорт общий и для точек аренды (WaveBsPointsService).
 */

const BASE = 'https://bsbord.com/v1';
const PREVIEW_MS = 10 * 60_000;
const CATALOG_MS = 60_000;
const KEEP_DAYS = 180;
const DAY_MS = 86_400_000;
/** Повтор неизвестного итога — только первые 20 часов: сервис помнит ответ на ключ повтора сутки. */
export const REPEAT_MS = 20 * 3_600_000;

/** Статусы проверки: ready — рассчитана; running — ушла; done / failed — готово; uncertain — итог неизвестен. */
export type TBsRunStatus = 'done' | 'failed' | 'ready' | 'running' | 'uncertain';

export interface IBsRunView {
    completedAt: null | string;
    costCredits: null | number;
    createdAt: string;
    error: null | string;
    estimatedCredits: number;
    id: string;
    node: null | { name: string; uuid: string };
    operators: string[];
    refundedCredits: null | number;
    rows: IBsRow[];
    skippedCount: number;
    sniHost: null | string;
    status: TBsRunStatus;
    target: string;
}

export interface IBsPreviewInput {
    host: string;
    icmp: boolean;
    nodeUuid?: string;
    operators: string[];
    port: number;
    sniHost?: string;
    tcp: boolean;
}

const accountKey = (session: IWaveIntegrationSession) => session.identity.slice(0, 16);

@Injectable()
export class WaveBsService {
    private readonly logger = new Logger(WaveBsService.name);
    private catalog: null | {
        account: string;
        at: number;
        unreadable: number;
        units: TBsUnit[];
    } = null;
    private readonly active = new Map<string, Promise<IBsRunView>>();
    private sweptAt = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly integrations: WaveIntegrationsService,
        private readonly incidents: WaveIncidentsService,
    ) {}

    // ── Транспорт ───────────────────────────────────────────────────────────────────

    public session(): Promise<IWaveIntegrationSession> {
        return this.integrations.session('bschecker');
    }

    public connected(): Promise<boolean> {
        return this.integrations.connected('bschecker');
    }

    public account(session: IWaveIntegrationSession): string {
        return accountKey(session);
    }

    /**
     * Запрос к BS Checker. key — ключ повтора платного или меняющего запроса: тогда обрыв, таймаут, ответ не JSON
     * (524 — «проба ещё идёт»), 500 и «запрос ещё выполняется» — итог неизвестен, повторять только тем же ключом.
     * 503 — сервис не взялся (кредиты не списаны). Меняющий запрос не уходит, если с чтения подключили другой ключ.
     */
    public async call(
        session: IWaveIntegrationSession,
        path: string,
        options: {
            body?: unknown;
            key?: string;
            long?: boolean;
            method?: 'GET' | 'POST' | 'PUT';
        } = {},
    ): Promise<Record<string, unknown>> {
        const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
        if (
            method !== 'GET' &&
            (await this.integrations.identity('bschecker')) !== session.identity
        )
            throw new BadRequestException(
                tl(
                    'The BS Checker connection has changed. Repeat the action from the refreshed page.',
                    'Подключение BS Checker изменилось. Повторите действие из обновлённой страницы.',
                ),
            );
        const key = options.key;
        let response: Response;
        try {
            response = await fetch(BASE + path, {
                method,
                headers: {
                    Authorization: `Bearer ${session.credentials.apiKey ?? ''}`,
                    ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
                    ...(key ? { 'Idempotency-Key': key } : {}),
                },
                ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
                redirect: 'error',
                // Платная проба идёт до пары минут: сервис держит соединение, а шлюз отдаёт 524 через 100 с.
                signal: AbortSignal.timeout(options.long ? 110_000 : 25_000),
            });
        } catch {
            throw new WaveBsError('connection_lost', !!key);
        }
        let data: Record<string, unknown>;
        try {
            data = asObject(JSON.parse(await readLimited(response)));
        } catch {
            throw new WaveBsError('invalid_response', !!key, response.ok ? 0 : response.status);
        }
        if (!response.ok) {
            const error = asObject(data.error);
            const code = typeof error.code === 'string' ? error.code : 'provider_error';
            const uncertain =
                !!key &&
                (code === 'request_in_progress' ||
                    (response.status >= 500 && response.status !== 503));
            throw new WaveBsError(code, uncertain, response.status, error.details ?? null);
        }
        return data;
    }

    // ── Страница ────────────────────────────────────────────────────────────────────

    /** Баланс и точки проверки. Не подключено — null. Сбой точек не прячет баланс: показываем, что есть. */
    public async workspace(): Promise<null | {
        account: IBsAccount;
        units: TBsUnit[];
        unitsError: null | string;
    }> {
        if (!(await this.integrations.connected('bschecker'))) return null;
        const session = await this.session();
        const [account, catalog] = await Promise.allSettled([
            this.call(session, '/account'),
            this.units(session),
        ]);
        if (account.status === 'rejected') {
            if (account.reason instanceof HttpException) throw account.reason;
            throw new WaveBsError('connection_lost', false);
        }
        const parsed = accountOf(account.value);
        if (!parsed)
            throw new HttpException(
                tl(
                    'The format of the BS Checker balance has changed. Nothing was started.',
                    'Формат баланса BS Checker изменился. Проверка не запускалась.',
                ),
                502,
            );
        // Баланс в подключении — в Cred, как в самом BS Checker.
        await this.integrations
            .setBalance('bschecker', String(parsed.totalCredits))
            .catch(() => undefined);
        const units = catalog.status === 'fulfilled' ? catalog.value : null;
        return {
            account: parsed,
            units: units?.units ?? [],
            unitsError:
                !units || units.unreadable
                    ? tl(
                          'Some points could not be loaded. Refresh the list before the check.',
                          'Часть точек не удалось загрузить. Обновите список перед проверкой.',
                      )
                    : null,
        };
    }

    /** Точки проверки — раз в минуту на аккаунт: каждый пересчёт цены не должен читать весь каталог заново. */
    private async units(session: IWaveIntegrationSession, fresh = false) {
        const account = accountKey(session);
        const cached = this.catalog;
        if (!fresh && cached && cached.account === account && Date.now() - cached.at < CATALOG_MS)
            return cached;
        const parsed = unitsOf(await this.call(session, '/operators?dpi=any'));
        this.catalog = { account, at: Date.now(), ...parsed };
        return this.catalog;
    }

    /** Подключения ноды для проверки: порт и имена SNI из её профиля; основное — первое Reality. */
    public async connections(nodeUuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid: nodeUuid },
            select: { uuid: true, name: true, address: true },
        });
        if (!node) throw new BadRequestException(tl('Node not found.', 'Нода не найдена.'));
        const rows = await this.prisma.configProfileInboundsToNodes.findMany({
            where: { nodeUuid },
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
        });
        const items: IBsConnection[] = rows
            .map((row) => row.configProfileInbounds)
            .filter((inbound) => Number.isInteger(inbound.port))
            .map((inbound) => ({
                tag: inbound.tag,
                protocol: inbound.type,
                security: inbound.security,
                network: inbound.network,
                port: inbound.port as number,
                names: inboundNames(inbound.rawInbound),
            }));
        return {
            node: { uuid: node.uuid, name: node.name, address: node.address },
            items,
            primary: primaryConnection(items)?.tag ?? null,
        };
    }

    // ── Расчёт и запуск ─────────────────────────────────────────────────────────────

    /** Цена до запуска — бесплатно. Расчёт живёт 10 минут и привязывает цель, точки, цену и ключ. */
    public async preview(input: IBsPreviewInput) {
        const host = cleanHost(input.host);
        if (!host)
            throw new BadRequestException(
                tl(
                    'Enter a public IP or a domain without a protocol and a path.',
                    'Введите публичный IP или домен без протокола и пути.',
                ),
            );
        let node: null | { name: string; uuid: string } = null;
        if (input.nodeUuid) {
            const found = await this.prisma.nodes.findUnique({
                where: { uuid: input.nodeUuid },
                select: { uuid: true, name: true, address: true },
            });
            if (!found || cleanHost(found.address) !== host)
                throw new BadRequestException(
                    tl(
                        'The node or its address has changed. Choose the node again.',
                        'Нода или её адрес изменились. Выберите ноду заново.',
                    ),
                );
            node = { uuid: found.uuid, name: found.name };
        }
        const session = await this.session();
        const operators = [...new Set(input.operators)];
        const usable = (catalog: { units: TBsUnit[] }) =>
            operators.every((key) =>
                catalog.units.some((unit) => unit.op_key === key && unit.probeable),
            );
        // Каталог — из запаса на минуту; не сошлось — перечитываем один раз (точку могли включить только что).
        if (!usable(await this.units(session)) && !usable(await this.units(session, true)))
            throw new BadRequestException(
                tl(
                    'The chosen points are unavailable now. Refresh the list.',
                    'Выбранные точки сейчас недоступны. Обновите список.',
                ),
            );
        const body = probeBody({
            host,
            port: input.port,
            operators,
            tcp: input.tcp,
            icmp: input.icmp,
            sniHost: input.sniHost ?? null,
        });
        const answer = await this.price(session, body);
        await this.sweep();
        const id = randomUUID();
        const expiresAt = new Date(Date.now() + PREVIEW_MS);
        await this.prisma.waveBsRun.create({
            data: {
                id,
                account: accountKey(session),
                nodeUuid: node?.uuid ?? null,
                nodeName: node?.name ?? null,
                target: body.target,
                sniHost: input.sniHost ?? null,
                operators: body.operators as never,
                body: body as never,
                estimated: answer.cost,
                status: 'ready',
                expiresAt,
            },
        });
        return {
            id,
            costCredits: answer.cost,
            fullCredits: answer.full,
            discountPct: answer.discount,
            levelName: answer.level,
            units: operators,
            expiresAt: expiresAt.toISOString(),
        };
    }

    /** Бесплатный расчёт у сервиса: цена — целое число Cred, иначе запуск невозможен. */
    private async price(session: IWaveIntegrationSession, body: IBsProbeBody) {
        let answer: Record<string, unknown>;
        try {
            answer = await this.call(session, '/probe/preview', { body });
        } catch (error) {
            const text =
                error instanceof HttpException
                    ? error.message
                    : tl(
                          'BS Checker could not count the price.',
                          'BS Checker не смог рассчитать стоимость.',
                      );
            throw new BadRequestException(
                `${text} ${tl('The check was not started.', 'Проверка не запущена.')}`,
            );
        }
        const cost = answer.cost_credits;
        if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 0)
            throw new BadRequestException(
                tl(
                    'The service did not return a correct price.',
                    'Сервис не вернул корректную стоимость.',
                ),
            );
        const level = asObject(answer.level);
        return {
            cost,
            full: typeof answer.full_credits === 'number' ? answer.full_credits : null,
            discount:
                typeof level.discount_pct === 'number' && level.discount_pct > 0
                    ? level.discount_pct
                    : null,
            level: typeof level.name === 'string' && level.name ? level.name : null,
        };
    }

    /** Платный запуск рассчитанной проверки. Повтор того же номера, пока идёт первый, ждёт его же. */
    public execute(id: string): Promise<IBsRunView> {
        const pending = this.active.get(id);
        if (pending) return pending;
        const task = this.run(id).finally(() => this.active.delete(id));
        this.active.set(id, task);
        return task;
    }

    private async run(id: string): Promise<IBsRunView> {
        const row = await this.prisma.waveBsRun.findUnique({ where: { id } });
        if (!row)
            throw new BadRequestException(
                tl('Count the price first.', 'Сначала рассчитайте стоимость.'),
            );
        const session = await this.session();
        if (row.account !== accountKey(session))
            throw new BadRequestException(
                tl(
                    'The BS Checker key has changed. Count the price again.',
                    'Ключ BS Checker сменился. Рассчитайте стоимость заново.',
                ),
            );
        if (row.status === 'done' || row.status === 'failed') return this.view(row);
        // Сервис помнит ответ на ключ повтора сутки: позже повтор стал бы новой платной проверкой.
        if (row.status !== 'ready' && Date.now() - row.createdAt.getTime() > REPEAT_MS)
            throw new BadRequestException(
                tl(
                    'BS Checker keeps the answer to a request for 24 hours — it can no longer be received again. Look at the balance and the history in the BS Checker cabinet; to check again, count a new price.',
                    'BS Checker хранит ответ на запрос сутки — получить его повторно уже нельзя. Посмотрите баланс и историю в кабинете BS Checker; чтобы проверить снова, рассчитайте новую цену.',
                ),
            );
        const body = row.body as unknown as IBsProbeBody;
        if (row.status === 'ready') {
            if (row.expiresAt.getTime() < Date.now())
                throw new BadRequestException(
                    tl(
                        'The price is outdated. Count it again.',
                        'Расчёт устарел. Рассчитайте стоимость заново.',
                    ),
                );
            const again = await this.price(session, body);
            if (again.cost > row.estimated)
                throw new BadRequestException(
                    tl(
                        `The price has grown to ${again.cost} Cred. Count it again before the run.`,
                        `Стоимость выросла до ${again.cost} Cred. Рассчитайте заново перед запуском.`,
                    ),
                );
        }
        await this.prisma.waveBsRun.update({
            where: { id },
            data: { status: 'running', error: null },
        });
        let data: Prisma.WaveBsRunUpdateInput;
        try {
            // Повтор — тем же ключом и тем же телом: обрыв, 524 и «ещё идёт» второго списания не дадут.
            const result = parseProbe(
                await this.call(session, '/probe', { body, key: id, long: true }),
            );
            if (result.unknownSni.length)
                this.logger.warn(
                    `BS Checker: итог SNI не распознан; поля: ${result.unknownSni.join(', ')}`,
                );
            // 200 с outcome «no_dpi_on» — точки сменили режим белого списка перед стартом, списания нет.
            if (result.outcome !== 'done')
                throw new WaveBsError(
                    result.outcome === 'no_dpi_on' ? 'no_dpi_on' : 'request_denied',
                    false,
                );
            data = {
                status: 'done',
                rows: result.rows as never,
                skipped: result.skipped,
                cost: result.cost,
                refunded: result.refunded,
                error: null,
                completedAt: new Date(),
            };
        } catch (error) {
            const uncertain = !(error instanceof WaveBsError) || error.uncertain;
            if (!(error instanceof WaveBsError))
                this.logger.warn(`BS Checker probe ${id}: ${errorText(error)}`);
            data = uncertain
                ? {
                      status: 'uncertain',
                      error: tl(
                          'The result is unknown yet. Get it with the same button: the repeat uses the same key — there will be no second charge.',
                          'Результат пока неизвестен. Получите его той же кнопкой: повтор уйдёт с тем же ключом — второго списания не будет.',
                      ),
                  }
                : {
                      status: 'failed',
                      error: `${(error as WaveBsError).text} ${tl('No credits were charged.', 'Кредиты не списаны.')}`,
                      completedAt: new Date(),
                  };
        }
        const saved = await this.prisma.waveBsRun.update({ where: { id }, data });
        if (saved.status === 'done' && saved.nodeUuid) await this.noteResult(saved);
        return this.view(saved);
    }

    public async get(id: string): Promise<IBsRunView> {
        const session = await this.session();
        const row = await this.prisma.waveBsRun.findUnique({ where: { id } });
        if (!row || row.account !== accountKey(session) || row.status === 'ready')
            throw new BadRequestException(tl('Check not found.', 'Проверка не найдена.'));
        return this.view(row);
    }

    /** Последние 100 запусков этого ключа — новые сверху; расчёты без запуска не показываются. */
    public async history(): Promise<IBsRunView[]> {
        if (!(await this.integrations.connected('bschecker'))) return [];
        const session = await this.session();
        const rows = await this.prisma.waveBsRun.findMany({
            where: { account: accountKey(session), status: { not: 'ready' } },
            orderBy: { createdAt: 'desc' },
            take: 100,
        });
        return rows.map((row) => this.view(row));
    }

    /** Уборка: расчёты без запуска старше часа, проверки старше 180 дней; точки — в WaveBsPointsService. */
    public async cleanup(): Promise<void> {
        await this.prisma.waveBsRun.deleteMany({
            where: {
                OR: [
                    { status: 'ready', createdAt: { lt: new Date(Date.now() - 3_600_000) } },
                    { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * DAY_MS) } },
                ],
            },
        });
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    /** Расчёт цены идёт сам при правке формы: незапущенные расчёты старше часа убираем — не чаще раза в 10 минут. */
    private async sweep() {
        if (Date.now() - this.sweptAt < 600_000) return;
        this.sweptAt = Date.now();
        await this.prisma.waveBsRun
            .deleteMany({
                where: { status: 'ready', createdAt: { lt: new Date(Date.now() - 3_600_000) } },
            })
            .catch(() => undefined);
    }

    /** Итог проверки ноды — строкой в её незакрытом событии, со ссылкой на проверку. */
    private async noteResult(row: { id: string; nodeUuid: null | string; rows: unknown }) {
        if (!row.nodeUuid) return;
        const verdict = bsVerdict((Array.isArray(row.rows) ? row.rows : []) as IBsRow[]);
        try {
            const open = (await this.incidents.listOpen()).filter(
                (incident) => incident.nodeUuid === row.nodeUuid && incident.kind !== 'wave',
            );
            for (const incident of open)
                await this.incidents.appendStep(incident.uuid, {
                    at: new Date().toISOString(),
                    step: 'bs_result',
                    tone:
                        verdict.level === 'good'
                            ? 'good'
                            : verdict.level === 'bad'
                              ? 'bad'
                              : verdict.level === 'warn'
                                ? 'warn'
                                : 'info',
                    data: { run: row.id, verdict: verdict.text },
                });
        } catch (error) {
            this.logger.warn(`BS note: ${errorText(error)}`);
        }
    }

    private view(row: {
        completedAt: Date | null;
        cost: null | number;
        createdAt: Date;
        error: null | string;
        estimated: number;
        id: string;
        nodeName: null | string;
        nodeUuid: null | string;
        operators: unknown;
        refunded: null | number;
        rows: unknown;
        skipped: number;
        sniHost: null | string;
        status: string;
        target: string;
    }): IBsRunView {
        return {
            id: row.id,
            status: row.status as TBsRunStatus,
            target: row.target,
            node: row.nodeUuid ? { uuid: row.nodeUuid, name: row.nodeName ?? '—' } : null,
            sniHost: row.sniHost,
            operators: Array.isArray(row.operators) ? row.operators.map(String) : [],
            estimatedCredits: row.estimated,
            costCredits: row.cost,
            refundedCredits: row.refunded,
            skippedCount: row.skipped,
            rows: (Array.isArray(row.rows) ? row.rows : []) as IBsRow[],
            error: row.error,
            createdAt: row.createdAt.toISOString(),
            completedAt: row.completedAt?.toISOString() ?? null,
        };
    }
}
