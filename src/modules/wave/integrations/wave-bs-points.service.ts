import { randomUUID } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';
import { z } from 'zod';

import { BadRequestException, HttpException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { tl } from '../wave-language';
import { WaveBsError } from './wave-bs.errors';
import {
    asObject,
    bsRentalCheckSchema,
    bsRentalSchema,
    bsWsConnectSchema,
    bsWsSchema,
    diffText,
    exitKey,
    exitsDiff,
    IBsWsExitInput,
    IBsWsVerify,
    rentalProblem,
    sameExits,
    TBsRental,
    TBsRentalTarget,
    TBsWs,
    validPointId,
    verifySign,
    wsInputOf,
    wsProblem,
    wsVerifyOf,
} from './wave-bs.logic';
import { WaveBsService } from './wave-bs.service';
import { errorText } from './wave-dns.service';
import { IWaveIntegrationSession } from './wave-integrations.types';

/**
 * Wave: точки BS Checker — аренда TCP/UDP (/v1/rentals) и точки WebSocket (/v1/ws). Выходы меняются целиком и только
 * после подтверждения «было → станет»: изменение получает свой ключ повтора (обрыв связи не применит его дважды), а
 * перед отправкой сверяется, не поменял ли выходы кто-то ещё. Своего журнала у точек WebSocket нет — историю точки
 * (изменения, итоги проверки серверов, просмотр настроек подключения) пишем сами в wave_bs_point_events.
 */

const CHANGE_MS = 10 * 60_000;
const KEEP_DAYS = 90;
const DAY_MS = 86_400_000;

export type TBsPointKind = 'rental' | 'ws';

type TNodeRef = { name: string; uuid: string };

/** Точка, выход которой ведёт на адрес ноды: что поменяется при переключении на резервный IP. */
export interface IBsSwitchItem {
    id: string;
    kind: TBsPointKind;
    name: string;
    /** Порты выходов с этим адресом (у точки может быть несколько). */
    ports: number[];
}

export interface IBsChangeResult {
    applied: boolean | null;
    changed: boolean | null;
    status: 'submitted' | 'uncertain';
    version: null | number;
    warnings: string[];
}

const unreadableText = (what: TBsPointKind) =>
    what === 'ws'
        ? tl(
              'The format of the BS Checker WebSocket point has changed — the panel could not read it.',
              'Формат точки WebSocket BS Checker изменился — панель не смогла её прочитать.',
          )
        : tl(
              'The format of the BS Checker rental point has changed — the panel could not read it.',
              'Формат точки аренды BS Checker изменился — панель не смогла её прочитать.',
          );

@Injectable()
export class WaveBsPointsService {
    private readonly logger = new Logger(WaveBsPointsService.name);
    private resolved = new Map<string, { addresses: string[]; at: number }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly bs: WaveBsService,
    ) {}

    // ── Списки ──────────────────────────────────────────────────────────────────────

    /**
     * Все точки аккаунта: WebSocket и TCP/UDP. Точки по одной — незнакомая точка не прячет остальные; сбой одного
     * раздела не прячет другой. У выходов — ноды, на которые они ведут (по адресу или IP домена).
     */
    public async points() {
        const session = await this.bs.session();
        const [rentals, ws] = await Promise.allSettled([
            this.bs.call(session, '/rentals'),
            this.bs.call(session, '/ws'),
        ]);
        const parse = <T>(
            result: PromiseSettledResult<Record<string, unknown>>,
            field: string,
            schema: z.ZodType<T>,
        ) => {
            if (result.status === 'rejected')
                return { items: [] as T[], unreadable: 0, error: errorText(result.reason) };
            const list = Array.isArray(result.value[field])
                ? (result.value[field] as unknown[])
                : [];
            const items: T[] = [];
            for (const raw of list) {
                const parsed = schema.safeParse(raw);
                if (parsed.success) items.push(parsed.data);
            }
            return { items, unreadable: list.length - items.length, error: null as null | string };
        };
        const tcp = parse(rentals, 'rentals', bsRentalSchema);
        const wsList = parse(ws, 'ws', bsWsSchema);
        const nodes = await this.nodeIndex([
            ...tcp.items.flatMap((rental) => rental.targets.map((target) => target.host)),
            ...wsList.items.flatMap((point) =>
                point.exits.flatMap((exit) => [exit.host, exit.ip ?? '']),
            ),
        ]);
        return {
            rentals: tcp.items.map((rental) => this.rentalView(rental, nodes)),
            ws: wsList.items.map((point) => this.wsView(point, nodes)),
            unreadable: tcp.unreadable + wsList.unreadable,
            errors: { rentals: tcp.error, ws: wsList.error },
        };
    }

    public async rental(id: string) {
        const rental = await this.readRental(await this.bs.session(), id);
        return this.rentalView(
            rental,
            await this.nodeIndex(rental.targets.map((target) => target.host)),
        );
    }

    public async ws(id: string) {
        const point = await this.readWs(await this.bs.session(), id);
        return this.wsView(
            point,
            await this.nodeIndex(point.exits.flatMap((exit) => [exit.host, exit.ip ?? ''])),
        );
    }

    // ── Изменение выходов ───────────────────────────────────────────────────────────

    /** Подготовка: проверить состав, запомнить «было → станет» на 10 минут. Сервису ничего не пишется. */
    public async prepare(
        kind: TBsPointKind,
        id: string,
        input: {
            balancing?: 'sticky' | 'weighted';
            exits?: IBsWsExitInput[];
            health_check?: 'fast' | 'standard' | 'tolerant';
            targets?: TBsRentalTarget[];
        },
        actor: null | string,
    ) {
        const session = await this.bs.session();
        let before: unknown[];
        let after: unknown[];
        let name: string;
        if (kind === 'rental') {
            const rental = await this.readRental(session, id);
            const targets = input.targets ?? [];
            const problem = rentalProblem(rental.proto, targets);
            if (problem) throw new BadRequestException(problem);
            before = rental.targets;
            after = targets;
            name = rental.label || rental.endpoint;
        } else {
            const point = await this.readWs(session, id);
            const exits = input.exits ?? [];
            const problem = wsProblem(exits, input.balancing ?? point.balancing ?? null);
            if (problem) throw new BadRequestException(problem);
            before = wsInputOf(point);
            after = exits;
            name = point.name;
        }
        const change = await this.prisma.waveBsChange.create({
            data: {
                id: randomUUID(),
                account: this.bs.account(session),
                kind,
                pointId: id,
                pointName: name,
                before: before as never,
                after: after as never,
                balancing: kind === 'ws' ? (input.balancing ?? null) : null,
                healthCheck: kind === 'ws' ? (input.health_check ?? null) : null,
                status: 'prepared',
                actor,
                expiresAt: new Date(Date.now() + CHANGE_MS),
            },
        });
        return {
            id: change.id,
            kind,
            pointId: id,
            before,
            after,
            expiresAt: change.expiresAt.toISOString(),
        };
    }

    /**
     * Отправить подготовленное изменение. Отправленное — вернуть тот же итог (без второй записи в историю);
     * неизвестный итог — повтор тем же ключом. Окончательный отказ сервиса — изменение закрыто, подготовьте заново.
     */
    public async execute(changeId: string, actor: null | string): Promise<IBsChangeResult> {
        const change = await this.prisma.waveBsChange.findUnique({ where: { id: changeId } });
        if (!change)
            throw new BadRequestException(
                tl('Prepare the change first.', 'Сначала подготовьте изменение.'),
            );
        const session = await this.bs.session();
        if (change.account !== this.bs.account(session))
            throw new BadRequestException(
                tl(
                    'The connection has changed. Prepare the change again.',
                    'Подключение изменилось. Подготовьте изменение заново.',
                ),
            );
        if (change.status === 'submitted') return change.result as unknown as IBsChangeResult;
        if (change.status === 'failed')
            throw new BadRequestException(
                tl(
                    'The service refused this change. Prepare it again.',
                    'Сервис отклонил это изменение. Подготовьте его заново.',
                ),
            );
        const kind = change.kind as TBsPointKind;
        if (change.status === 'prepared') {
            if (change.expiresAt.getTime() < Date.now())
                throw new BadRequestException(
                    tl(
                        'The confirmation is outdated. Prepare the change again.',
                        'Подтверждение устарело. Подготовьте изменение заново.',
                    ),
                );
            // Выходы меняли из кабинета BS Checker или другой вкладкой — их изменение не затираем.
            const current =
                kind === 'rental'
                    ? (await this.readRental(session, change.pointId)).targets
                    : wsInputOf(await this.readWs(session, change.pointId));
            if (!sameExits(current, change.before as never))
                throw new BadRequestException(
                    tl(
                        'The exits of the point have already changed. Refresh the point and prepare the change again.',
                        'Выходы точки уже изменились. Обновите точку и подготовьте изменение заново.',
                    ),
                );
        }
        const started = await this.prisma.waveBsChange.updateMany({
            where: { id: changeId, status: { in: ['prepared', 'uncertain', 'started'] } },
            data: { status: 'started' },
        });
        if (!started.count)
            return (
                ((await this.prisma.waveBsChange.findUnique({ where: { id: changeId } }))
                    ?.result as unknown as IBsChangeResult) ?? {
                    status: 'uncertain',
                    changed: null,
                    applied: null,
                    version: null,
                    warnings: [],
                }
            );
        const diff = exitsDiff(change.before as never, change.after as never);
        try {
            const response =
                kind === 'rental'
                    ? await this.bs.call(
                          session,
                          `/rentals/${encodeURIComponent(change.pointId)}/targets`,
                          { body: { targets: change.after }, key: changeId, method: 'PUT' },
                      )
                    : await this.bs.call(
                          session,
                          `/ws/${encodeURIComponent(change.pointId)}/exits`,
                          {
                              body: {
                                  exits: change.after,
                                  ...(change.balancing ? { balancing: change.balancing } : {}),
                                  ...(change.healthCheck
                                      ? { health_check: change.healthCheck }
                                      : {}),
                              },
                              key: changeId,
                              method: 'PUT',
                          },
                      );
            const apply = asObject(response.apply);
            const result: IBsChangeResult = {
                status: 'submitted',
                changed: typeof response.changed === 'boolean' ? response.changed : null,
                applied: typeof response.applied === 'boolean' ? response.applied : null,
                version: typeof apply.version === 'number' ? apply.version : null,
                warnings: [
                    ...(Array.isArray(response.warnings)
                        ? response.warnings.filter(
                              (item): item is string => typeof item === 'string',
                          )
                        : []),
                    ...(typeof response.issue === 'string' && response.issue
                        ? [response.issue]
                        : []),
                ],
            };
            await this.prisma.waveBsChange.update({
                where: { id: changeId },
                data: {
                    status: 'submitted',
                    result: result as never,
                    actor: actor ?? change.actor,
                },
            });
            await this.event(
                session,
                kind,
                change.pointId,
                'changed',
                { ...diff, changeId },
                actor,
            );
            return result;
        } catch (error) {
            if (error instanceof WaveBsError && !error.uncertain) {
                await this.prisma.waveBsChange.update({
                    where: { id: changeId },
                    data: { status: 'failed', result: { error: error.text } as never },
                });
                await this.event(
                    session,
                    kind,
                    change.pointId,
                    'change_failed',
                    { ...diff, error: error.text },
                    actor,
                );
                throw new BadRequestException(error.text);
            }
            if (error instanceof HttpException && !(error instanceof WaveBsError)) {
                // «Подключение изменилось» и т. п. — запрос не уходил: изменение можно отправить снова.
                await this.prisma.waveBsChange.update({
                    where: { id: changeId },
                    data: { status: change.status === 'uncertain' ? 'uncertain' : 'prepared' },
                });
                throw error;
            }
            const result: IBsChangeResult = {
                status: 'uncertain',
                changed: null,
                applied: null,
                version: null,
                warnings: [
                    tl(
                        'No answer received. A repeat uses the same change key — there will be no second change; the applied state is shown on the point card.',
                        'Ответ не получен. Повтор уйдёт с тем же ключом изменения — второго изменения не будет; применилось ли, видно в карточке точки.',
                    ),
                ],
            };
            await this.prisma.waveBsChange.update({
                where: { id: changeId },
                data: { status: 'uncertain', result: result as never },
            });
            return result;
        }
    }

    // ── Переключение ноды на резервный IP ───────────────────────────────────────────

    public connected(): Promise<boolean> {
        return this.bs.connected();
    }

    /**
     * Точки, у которых выход ведёт на этот IP (буквально, не доменом: домен поменяет шаг DNS). Не подключено —
     * пусто; не прочитались — пусто и причина (переключение всё равно идёт, мосты останутся на старом адресе).
     */
    public async on(address: string): Promise<{ items: IBsSwitchItem[]; note: null | string }> {
        if (!(await this.bs.connected())) return { items: [], note: null };
        try {
            const session = await this.bs.session();
            const [rentals, ws] = await Promise.all([
                this.bs.call(session, '/rentals'),
                this.bs.call(session, '/ws'),
            ]);
            const target = exitKey({ host: address, port: 0 });
            const hits = (rows: { host: string; port: number }[]) =>
                rows
                    .filter((row) => exitKey({ host: row.host, port: 0 }) === target)
                    .map((row) => row.port);
            const items: IBsSwitchItem[] = [];
            for (const raw of Array.isArray(ws.ws) ? ws.ws : []) {
                const point = bsWsSchema.safeParse(raw);
                if (!point.success) continue;
                const ports = hits(point.data.exits);
                if (ports.length)
                    items.push({ kind: 'ws', id: point.data.id, name: point.data.name, ports });
            }
            for (const raw of Array.isArray(rentals.rentals) ? rentals.rentals : []) {
                const rental = bsRentalSchema.safeParse(raw);
                if (!rental.success) continue;
                const ports = hits(rental.data.targets);
                if (ports.length)
                    items.push({
                        kind: 'rental',
                        id: rental.data.id,
                        name: rental.data.label || rental.data.endpoint,
                        ports,
                    });
            }
            return { items, note: null };
        } catch (error) {
            return { items: [], note: errorText(error) };
        }
    }

    /**
     * Заменить старый адрес новым в выходах точки — тем же путём, что и правка из окна: «было → станет», ключ
     * повтора, сверка чужих правок, запись в историю точки. Порт, вес и роль выхода не меняются.
     */
    public async replaceAddress(
        item: IBsSwitchItem,
        from: string,
        to: string,
        actor: null | string,
    ): Promise<{ error: null | string; ok: boolean }> {
        const target = exitKey({ host: from, port: 0 });
        const swap = <T extends { host: string }>(rows: T[]): T[] =>
            rows.map((row) =>
                exitKey({ host: row.host, port: 0 }) === target ? { ...row, host: to } : row,
            );
        try {
            const session = await this.bs.session();
            const prepared =
                item.kind === 'ws'
                    ? await this.prepare(
                          'ws',
                          item.id,
                          { exits: swap(wsInputOf(await this.readWs(session, item.id))) },
                          actor,
                      )
                    : await this.prepare(
                          'rental',
                          item.id,
                          { targets: swap((await this.readRental(session, item.id)).targets) },
                          actor,
                      );
            const result = await this.execute(prepared.id, actor);
            return result.status === 'submitted'
                ? { ok: true, error: null }
                : {
                      ok: false,
                      error: tl(
                          'No answer from BS Checker — check the point.',
                          'BS Checker не ответил — проверьте точку.',
                      ),
                  };
        } catch (error) {
            return { ok: false, error: errorText(error) };
        }
    }

    // ── Проверка выходов ────────────────────────────────────────────────────────────

    /** «Проверить с точки»: доступны ли сохранённые выходы аренды с её сервера (сервис держит ответ до 25 с). */
    public async check(id: string) {
        const session = await this.bs.session();
        const response = await this.bs.call(session, `/rentals/${this.pointId(id)}/check?wait=25`, {
            body: {},
            long: true,
        });
        return this.readCheck(response);
    }

    public async checkResult(id: string, checkId: string) {
        const session = await this.bs.session();
        const response = await this.bs.call(
            session,
            `/rentals/${this.pointId(id)}/check/${this.pointId(checkId)}`,
        );
        return this.readCheck(response);
    }

    /**
     * Итог проверки серверов точкой WebSocket после изменения. Когда итог известен, он один раз пишется в историю
     * точки (от имени панели): тот же итог повторно — нет, другой (сервер починили) — да.
     */
    public async verify(id: string, changeId: null | string): Promise<IBsWsVerify> {
        const session = await this.bs.session();
        const point = await this.readWs(session, id);
        const result = wsVerifyOf(point);
        if (!result.done || !changeId) return result;
        const change = await this.prisma.waveBsChange.findUnique({ where: { id: changeId } });
        if (
            !change ||
            change.kind !== 'ws' ||
            change.pointId !== point.id ||
            change.status !== 'submitted' ||
            change.account !== this.bs.account(session)
        )
            return result;
        const sign = verifySign(result.failing);
        const marked = await this.prisma.waveBsChange.updateMany({
            where: { id: changeId, OR: [{ verified: null }, { verified: { not: sign } }] },
            data: { verified: sign },
        });
        if (marked.count)
            await this.event(
                session,
                'ws',
                point.id,
                'verified',
                { total: result.total, working: result.working, failing: result.failing },
                null,
            );
        return result;
    }

    /** Настройки подключения точки WebSocket — секреты. Просмотр пишется в историю точки и в журнал панели. */
    public async connect(id: string, actor: null | string) {
        const session = await this.bs.session();
        const raw = await this.bs.call(session, `/ws/${this.pointId(id)}/connect`);
        const parsed = bsWsConnectSchema.safeParse(raw);
        if (!parsed.success) {
            this.logger.warn(
                `BS Checker connect: ${parsed.error.issues.map((issue) => issue.path.join('.') || 'ответ').join(', ')}`,
            );
            throw new HttpException(
                tl(
                    'The format of the BS Checker connection settings has changed — the panel could not read them.',
                    'Формат настроек подключения BS Checker изменился — панель не смогла их прочитать.',
                ),
                502,
            );
        }
        await this.event(session, 'ws', parsed.data.id, 'connect_viewed', {}, actor);
        await this.prisma.waveAuditLog
            .create({
                data: {
                    actorType: actor ? 'admin' : 'system',
                    actorName: actor,
                    actorUuid: null,
                    action: 'Viewed the connection settings of a BS Checker point',
                    method: 'GET',
                    path: `/api/wave/integrations/bschecker/ws/${parsed.data.id}/connect`,
                    target: parsed.data.name,
                    ip: null,
                    status: 200,
                    durationMs: 0,
                },
            })
            .catch((error: unknown) => this.logger.warn(`Audit: ${errorText(error)}`));
        return parsed.data;
    }

    // ── История точки ───────────────────────────────────────────────────────────────

    /** Что делали с точкой через панель за 90 дней — новые сверху, не больше 50. */
    public async history(kind: TBsPointKind, id: string) {
        const session = await this.bs.session();
        this.pointId(id);
        const rows = await this.prisma.waveBsPointEvent.findMany({
            where: {
                account: this.bs.account(session),
                kind,
                pointId: id,
                createdAt: { gte: new Date(Date.now() - KEEP_DAYS * DAY_MS) },
            },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
        return rows.map((row) => {
            const data = asObject(row.data);
            const list = (value: unknown) =>
                Array.isArray(value)
                    ? value.filter((item): item is string => typeof item === 'string')
                    : [];
            const what =
                kind === 'ws' ? tl('Servers', 'Серверы') : tl('Exit addresses', 'Выходные адреса');
            const base = { at: row.createdAt.toISOString(), by: row.actor };
            switch (row.action) {
                case 'changed':
                    return {
                        ...base,
                        tone: 'acc',
                        title:
                            kind === 'ws'
                                ? tl('Servers changed', 'Серверы изменены')
                                : tl('Exit addresses changed', 'Выходные адреса изменены'),
                        detail: diffText({
                            added: list(data.added),
                            removed: list(data.removed),
                            changed: list(data.changed),
                        }),
                    };
                case 'change_failed':
                    return {
                        ...base,
                        tone: 'crit',
                        title: `${what} ${tl('not changed', 'не изменены')}`,
                        detail: typeof data.error === 'string' ? data.error : null,
                    };
                case 'verified': {
                    const failing = list(data.failing);
                    const total = Number(data.total) || 0;
                    return failing.length
                        ? {
                              ...base,
                              tone: 'crit',
                              title:
                                  failing.length === 1
                                      ? tl(
                                            'A server does not answer the point',
                                            'Сервер не отвечает точке',
                                        )
                                      : tl(
                                            'Servers do not answer the point',
                                            'Серверы не отвечают точке',
                                        ),
                              detail: failing.join(', '),
                          }
                        : {
                              ...base,
                              tone: 'ok',
                              title: tl('The point checked the servers', 'Точка проверила серверы'),
                              detail: total
                                  ? tl(`all ${total} work`, `все ${total} работают`)
                                  : null,
                          };
                }
                case 'exit_down':
                case 'exit_up':
                    return {
                        ...base,
                        tone: row.action === 'exit_up' ? 'ok' : 'crit',
                        title:
                            row.action === 'exit_up'
                                ? tl(
                                      'The server answers the point again',
                                      'Сервер снова отвечает точке',
                                  )
                                : tl(
                                      'The server stopped answering the point',
                                      'Сервер перестал отвечать точке',
                                  ),
                        detail: [data.label, data.hint]
                            .filter((part): part is string => typeof part === 'string' && !!part)
                            .join(' — '),
                    };
                case 'rental_down':
                case 'rental_backup':
                case 'rental_up':
                    return {
                        ...base,
                        tone:
                            row.action === 'rental_up'
                                ? 'ok'
                                : row.action === 'rental_backup'
                                  ? 'warn'
                                  : 'crit',
                        title:
                            row.action === 'rental_up'
                                ? tl('The main exit works again', 'Снова работает основной выход')
                                : row.action === 'rental_backup'
                                  ? tl(
                                        'The main exit does not answer — the backup works',
                                        'Основной выход не отвечает — работает резервный',
                                    )
                                  : tl('The exits do not answer', 'Выходы не отвечают'),
                        detail: null,
                    };
                default:
                    return {
                        ...base,
                        tone: 'muted',
                        title: tl('Connection settings opened', 'Открыты настройки подключения'),
                        detail: null,
                    };
            }
        });
    }

    /** Уборка: изменения и история точек старше 90 дней. */
    public async cleanup(): Promise<void> {
        const before = new Date(Date.now() - KEEP_DAYS * DAY_MS);
        await this.prisma.waveBsChange.deleteMany({ where: { createdAt: { lt: before } } });
        await this.prisma.waveBsPointEvent.deleteMany({ where: { createdAt: { lt: before } } });
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private pointId(id: string): string {
        if (!validPointId(id))
            throw new BadRequestException(tl('Invalid point.', 'Некорректная точка.'));
        return encodeURIComponent(id);
    }

    /** Ответ BS Checker — не ввод владельца: незнакомый вид — 502 «формат изменился»; в журнал — только пути полей. */
    private read<T>(schema: z.ZodType<T>, data: unknown, kind: TBsPointKind): T {
        const parsed = schema.safeParse(data);
        if (parsed.success) return parsed.data;
        this.logger.warn(
            `BS Checker ${kind}: ${parsed.error.issues.map((issue) => issue.path.join('.') || 'ответ').join(', ')}`,
        );
        throw new HttpException(unreadableText(kind), 502);
    }

    private async readRental(session: IWaveIntegrationSession, id: string): Promise<TBsRental> {
        return this.read(
            bsRentalSchema,
            await this.bs.call(session, `/rentals/${this.pointId(id)}`),
            'rental',
        );
    }

    private async readWs(session: IWaveIntegrationSession, id: string): Promise<TBsWs> {
        return this.read(bsWsSchema, await this.bs.call(session, `/ws/${this.pointId(id)}`), 'ws');
    }

    /** Итог «Проверить с точки»: ответ сервиса разобран на сервере (раньше уходил в браузер как есть). */
    private readCheck(response: Record<string, unknown>) {
        const parsed = bsRentalCheckSchema.safeParse(response.check ?? response);
        if (!parsed.success)
            throw new HttpException(
                tl(
                    'The format of the point check has changed — the panel could not read it.',
                    'Формат проверки с точки изменился — панель не смогла его прочитать.',
                ),
                502,
            );
        return parsed.data;
    }

    private async event(
        session: IWaveIntegrationSession,
        kind: TBsPointKind,
        pointId: string,
        action: 'change_failed' | 'changed' | 'connect_viewed' | 'verified',
        data: Record<string, unknown>,
        actor: null | string,
    ) {
        await this.prisma.waveBsPointEvent
            .create({
                data: {
                    account: this.bs.account(session),
                    kind,
                    pointId,
                    action,
                    data: data as never,
                    actor,
                },
            })
            .catch((error: unknown) => this.logger.warn(`BS point event: ${errorText(error)}`));
    }

    /**
     * Какие ноды за адресами выходов: адрес ноды совпал с адресом выхода (без регистра и скобок) или домен выхода
     * указывает на адрес ноды. Домены разрешаем не чаще раза в 10 минут.
     */
    private async nodeIndex(hosts: string[]): Promise<Map<string, TNodeRef>> {
        const norm = (value: string) =>
            value
                .trim()
                .toLowerCase()
                .replace(/^\[(.*)\]$/, '$1');
        const nodes = await this.prisma.nodes.findMany({
            select: { uuid: true, name: true, address: true },
        });
        const byAddress = new Map(
            nodes.map((node) => [norm(node.address), { uuid: node.uuid, name: node.name }]),
        );
        const index = new Map<string, TNodeRef>();
        for (const host of new Set(hosts.map(norm).filter(Boolean))) {
            const direct = byAddress.get(host);
            if (direct) {
                index.set(host, direct);
                continue;
            }
            if (isIP(host)) continue;
            for (const address of await this.resolve(host)) {
                const node = byAddress.get(address);
                if (node) {
                    index.set(host, node);
                    break;
                }
            }
        }
        return index;
    }

    private async resolve(host: string): Promise<string[]> {
        const cached = this.resolved.get(host);
        if (cached && Date.now() - cached.at < 600_000) return cached.addresses;
        const addresses = [
            ...(await dnsPromises.resolve4(host).catch(() => [] as string[])),
            ...(await dnsPromises.resolve6(host).catch(() => [] as string[])),
        ].map((address) => address.toLowerCase());
        if (this.resolved.size > 500) this.resolved.clear();
        this.resolved.set(host, { at: Date.now(), addresses });
        return addresses;
    }

    private rentalView(rental: TBsRental, nodes: Map<string, TNodeRef>) {
        const node = (host: string) =>
            nodes.get(
                host
                    .trim()
                    .toLowerCase()
                    .replace(/^\[(.*)\]$/, '$1'),
            ) ?? null;
        return {
            ...rental,
            targets: rental.targets.map((target) => ({ ...target, node: node(target.host) })),
        };
    }

    private wsView(point: TBsWs, nodes: Map<string, TNodeRef>) {
        const node = (value: null | string | undefined) =>
            value
                ? (nodes.get(
                      value
                          .trim()
                          .toLowerCase()
                          .replace(/^\[(.*)\]$/, '$1'),
                  ) ?? null)
                : null;
        return {
            ...point,
            exits: point.exits.map((exit) => ({
                ...exit,
                key: exitKey(exit),
                node: node(exit.host) ?? node(exit.ip),
            })),
        };
    }
}
