import { WaveBillingItem, WaveBillingPayment } from '@prisma/client';

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { tl } from '../wave-language';
import { IWaveDayRates, WaveBillingRatesService } from './wave-billing-rates.service';
import {
    autoChargeIsStale,
    dueStateOf,
    extendTarget,
    IWaveBillingSchedule,
    localDate,
    localMidnight,
    occurrenceDates,
    occurrencesUntil,
    periodBounds,
    timesPerYear,
    toRubMinor,
    TWaveBillingCurrency,
    TWaveBillingDueState,
    TWaveBillingKind,
    TWaveBillingPeriodUnit,
    TWaveBillingStatPeriod,
    validTimeZone,
    WAVE_BILLING_KINDS,
    WAVE_BILLING_STAT_PERIODS,
} from './wave-billing.logic';
import { TWaveBillingExtend, TWaveBillingUpsert } from './wave-billing.schemas';

const DAY_MS = 86_400_000;
/** Кем записано продление, которое панель сделала сама по автоплатежу. */
export const WAVE_AUTO_CHARGE_ACTOR = 'Автоплатёж';
const IMPORTED_KEY = 'billing.imported';
const NOTES_KEY = 'billing.provider-notes';

export interface IWaveBillingProvider {
    faviconLink: null | string;
    loginUrl: null | string;
    name: string;
    uuid: string;
}

export interface IWaveBillingItem {
    amountMinor: number;
    amountRubTodayMinor: null | number;
    archivedAt: null | string;
    autoCharge: boolean;
    billingDay: null | number;
    billingTimeZone: string;
    createdAt: string;
    currency: TWaveBillingCurrency;
    domain: null | string;
    dueState: TWaveBillingDueState;
    id: string;
    kind: TWaveBillingKind;
    nodes: { exists: boolean; name: string; uuid: string }[];
    note: null | string;
    paidUntil: string;
    periodCount: number;
    periodUnit: TWaveBillingPeriodUnit;
    provider: IWaveBillingProvider | null;
    providerUuid: null | string;
    remindDays: null | number;
    title: string;
}

export interface IWaveBillingPayment {
    actor: null | string;
    amountMinor: number;
    amountRubMinor: number;
    counted: boolean;
    currency: TWaveBillingCurrency;
    extendedFrom: string;
    extendedTo: string;
    id: string;
    itemId: string;
    paidAt: string;
    rate: number;
    undoable: boolean;
}

export interface IWaveBillingTotal {
    byCurrency: { amountMinor: number; currency: TWaveBillingCurrency }[];
    expectedRubMinor: number;
    from: string;
    payments: number;
    spentRubMinor: number;
    to: string;
}

export interface IWaveBillingForecastItem {
    amountMinor: number;
    auto: boolean;
    currency: TWaveBillingCurrency;
    date: string;
    itemId: string;
    overdue: boolean;
    provider: null | string;
    rubMinor: null | number;
    title: string;
}

/** Ссылка на ноду в оплате: имя — копия на случай, если ноду удалят. */
interface INodeRef {
    name: string;
    uuid: string;
}

interface IContext {
    nodes: Map<string, string>;
    providers: Map<string, IWaveBillingProvider>;
    rates: IWaveDayRates | null;
}

const minor = (amount: number): number => Math.round(amount * 100);
const num = (value: bigint | number): number => Number(value);

const schedule = (row: WaveBillingItem): IWaveBillingSchedule => ({
    paidUntil: row.paidUntil,
    periodUnit: row.periodUnit as TWaveBillingPeriodUnit,
    periodCount: row.periodCount,
    billingDay: row.billingDay,
    billingTimeZone: row.billingTimeZone,
});

const nodeRefs = (value: unknown): INodeRef[] =>
    Array.isArray(value)
        ? value.flatMap((entry) => {
              const ref = entry as Partial<INodeRef> | null;
              return ref && typeof ref.uuid === 'string'
                  ? [{ uuid: ref.uuid, name: String(ref.name ?? '') }]
                  : [];
          })
        : [];

const rateOf = (currency: TWaveBillingCurrency, rates: IWaveDayRates | null): null | number =>
    currency === 'RUB' ? 1 : currency === 'USD' ? (rates?.usd ?? null) : (rates?.eur ?? null);

/**
 * Wave: биллинг — что и когда оплачивать, продления, итоги, прогноз и статистика. Перенос из nodeservice
 * (apps/api/src/modules/billing/billing.service.ts) на Prisma. Провайдеры — infra_providers Ремны.
 */
@Injectable()
export class WaveBillingService {
    private readonly logger = new Logger(WaveBillingService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly rates: WaveBillingRatesService,
        private readonly monitorSettings: WaveMonitorSettingsService,
    ) {}

    /** Пояс владельца: из настроек мониторинга (а те — из настроек копий), иначе UTC. */
    public async timeZone(): Promise<string> {
        try {
            return validTimeZone((await this.monitorSettings.get()).timeZone);
        } catch {
            return 'UTC';
        }
    }

    // ── Оплаты ─────────────────────────────────────────────────────────────────────────

    public async list(archived: boolean): Promise<{ items: IWaveBillingItem[] }> {
        const rows = await this.prisma.waveBillingItem.findMany({
            where: { archivedAt: archived ? { not: null } : null },
            orderBy: archived ? { archivedAt: 'desc' } : { paidUntil: 'asc' },
        });
        const ctx = await this.context(rows);
        const now = new Date();
        return { items: rows.map((row) => this.toDto(row, ctx, now)) };
    }

    public async get(id: string): Promise<IWaveBillingItem> {
        const row = await this.findRow(id);
        return this.toDto(row, await this.context([row]), new Date());
    }

    public async create(body: TWaveBillingUpsert): Promise<IWaveBillingItem> {
        const values = await this.values(body, null);
        const row = await this.prisma.waveBillingItem.create({ data: values });
        return this.get(row.id);
    }

    public async update(id: string, body: TWaveBillingUpsert): Promise<IWaveBillingItem> {
        const before = await this.findRow(id);
        const values = await this.values(body, before);
        await this.prisma.waveBillingItem.update({
            where: { id },
            data: {
                ...values,
                // Срок сдвинули вручную — напоминания для нового срока пойдут заново.
                ...(values.paidUntil.getTime() !== before.paidUntil.getTime()
                    ? { notifiedState: null, notifiedAt: null }
                    : {}),
            },
        });
        return this.get(id);
    }

    public async remove(id: string): Promise<void> {
        await this.findRow(id);
        await this.prisma.waveBillingItem.delete({ where: { id } });
    }

    public async setArchived(id: string, archived: boolean): Promise<IWaveBillingItem> {
        const before = await this.findRow(id);
        const disableStaleAuto =
            !archived && before.autoCharge && autoChargeIsStale(schedule(before), new Date());
        await this.prisma.waveBillingItem.update({
            where: { id },
            data: {
                archivedAt: archived ? new Date() : null,
                ...(disableStaleAuto ? { autoCharge: false } : {}),
            },
        });
        return this.get(id);
    }

    /** «Продлить»: новая дата — от текущей «оплачено до»; запись оплаты пишется всегда. */
    public async extend(
        id: string,
        req: TWaveBillingExtend,
        actor: null | string,
    ): Promise<{ item: IWaveBillingItem; payment: IWaveBillingPayment }> {
        const row = await this.findRow(id);
        const to = extendTarget(schedule(row), req);
        if (!to) {
            throw new BadRequestException(
                tl(
                    'A one-time payment is extended by a number of days or to an exact date',
                    'Разовую оплату продлевают на число дней или до точной даты',
                ),
            );
        }
        if (to.getTime() === row.paidUntil.getTime()) {
            throw new BadRequestException(
                tl('The new date is the same as the current one', 'Новая дата совпадает с текущей'),
            );
        }
        const amountMinor = req.amount !== undefined ? minor(req.amount) : num(row.amountMinor);
        const payment = await this.recordExtend(row, to, req.count, amountMinor, actor);
        return { item: await this.get(id), payment: this.paymentDto(payment, true) };
    }

    public async payments(id: string): Promise<{ items: IWaveBillingPayment[] }> {
        const row = await this.findRow(id);
        const rows = await this.prisma.waveBillingPayment.findMany({
            where: { itemId: id },
            orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
            take: 100,
        });
        return {
            items: rows.map((payment, index) =>
                this.paymentDto(
                    payment,
                    index === 0 && payment.extendedTo.getTime() === row.paidUntil.getTime(),
                ),
            ),
        };
    }

    /** Поправить дату или сумму оплаты: курс берётся на новую дату. */
    public async updatePayment(
        id: string,
        req: { amount?: number; paidAt?: string },
    ): Promise<IWaveBillingPayment> {
        const payment = await this.findPayment(id);
        const paidAt = req.paidAt ? new Date(req.paidAt) : payment.paidAt;
        if (req.paidAt && paidAt.getTime() > Date.now() + 10 * 60_000) {
            throw new BadRequestException(
                tl(
                    'The payment date cannot be in the future',
                    'Дата оплаты не может быть в будущем',
                ),
            );
        }
        const amountMinor = req.amount !== undefined ? minor(req.amount) : num(payment.amountMinor);
        const counted = req.amount !== undefined ? true : payment.counted;
        const rate = await this.rates.rate(payment.currency as TWaveBillingCurrency, paidAt);
        const row = await this.prisma.waveBillingPayment.update({
            where: { id },
            data: {
                paidAt,
                amountMinor,
                counted,
                rate: rate ?? 0,
                amountRubMinor: counted && rate !== null ? toRubMinor(amountMinor, rate) : 0,
            },
        });
        const latest = await this.prisma.waveBillingPayment.findFirst({
            where: { itemId: row.itemId },
            orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        const item = await this.findRow(row.itemId);
        return this.paymentDto(
            row,
            latest?.id === row.id && row.extendedTo.getTime() === item.paidUntil.getTime(),
        );
    }

    /** Отменить последнее продление: дата возвращается, запись оплаты удаляется. */
    public async undo(paymentId: string): Promise<IWaveBillingItem> {
        const payment = await this.findPayment(paymentId);
        const item = await this.findRow(payment.itemId);
        const latest = await this.prisma.waveBillingPayment.findFirst({
            where: { itemId: item.id },
            orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
            select: { id: true },
        });
        if (
            latest?.id !== payment.id ||
            payment.extendedTo.getTime() !== item.paidUntil.getTime()
        ) {
            throw new ConflictException(
                tl(
                    'Only the last extension can be undone, while the date has not changed',
                    'Отменить можно только последнее продление, пока дату не меняли',
                ),
            );
        }
        await this.prisma.$transaction([
            this.prisma.waveBillingPayment.delete({ where: { id: payment.id } }),
            this.prisma.waveBillingItem.update({
                where: { id: item.id },
                data: {
                    paidUntil: payment.extendedFrom,
                    ...(payment.actor === WAVE_AUTO_CHARGE_ACTOR ? { autoCharge: false } : {}),
                    notifiedState: null,
                    notifiedAt: null,
                },
            }),
        ]);
        return this.get(item.id);
    }

    // ── Итоги, прогноз, статистика ────────────────────────────────────────────────────

    public async summary(tzRaw?: string) {
        const tz = validTimeZone(tzRaw, await this.timeZone());
        const now = new Date();
        const [active, archivedCount] = await Promise.all([
            this.activeRows(),
            this.prisma.waveBillingItem.count({ where: { archivedAt: { not: null } } }),
        ]);
        const rates = await this.rates.ratesOn(now).catch(() => null);
        const [day, week, month, year] = await Promise.all(
            WAVE_BILLING_STAT_PERIODS.map((period) => {
                const bounds = periodBounds(period, now, tz);
                return this.total(bounds.from, bounds.to, active, now, rates);
            }),
        );
        const first = active[0];
        const byKind = Object.fromEntries(
            WAVE_BILLING_KINDS.map((kind) => [
                kind,
                active.filter((row) => row.kind === kind).length,
            ]),
        ) as Record<TWaveBillingKind, number>;
        return {
            day,
            week,
            month,
            year,
            overdue: active.filter((row) => dueStateOf(row, now) === 'overdue').length,
            dueToday: active.filter((row) => dueStateOf(row, now) === 'today').length,
            next: first
                ? {
                      itemId: first.id,
                      title: first.title,
                      paidUntil: first.paidUntil.toISOString(),
                      amountMinor: num(first.amountMinor),
                      currency: first.currency as TWaveBillingCurrency,
                  }
                : null,
            rates: {
                USD: rates?.usd ?? null,
                EUR: rates?.eur ?? null,
                date: rates?.date ?? null,
                fetchedAt: rates?.fetchedAt.toISOString() ?? null,
                failing: this.rates.failingToday(),
            },
            counts: { active: active.length, archived: archivedCount, byKind },
        };
    }

    public async stats(period: TWaveBillingStatPeriod, tzRaw?: string) {
        const tz = validTimeZone(tzRaw, await this.timeZone());
        const now = new Date();
        const active = await this.activeRows();
        const rates = await this.rates.ratesOn(now).catch(() => null);
        const bounds = periodBounds(period, now, tz);
        const total = await this.total(bounds.from, bounds.to, active, now, rates);
        const yearBounds = periodBounds('year', now, tz);
        const rows = await this.prisma.waveBillingPayment.findMany({
            where: { counted: true, paidAt: { gte: yearBounds.from, lt: yearBounds.to } },
            select: {
                amountRubMinor: true,
                paidAt: true,
                item: { select: { kind: true, providerUuid: true } },
            },
        });
        const providers = await this.providerMap();
        const byProvider = new Map<
            string,
            { name: string; providerUuid: null | string; rubMinor: number }
        >();
        const kinds = new Map<string, number>();
        for (const row of rows) {
            if (row.paidAt < bounds.from || row.paidAt >= bounds.to) continue;
            const rub = num(row.amountRubMinor);
            const key = row.item.providerUuid ?? '—';
            const current = byProvider.get(key) ?? {
                providerUuid: row.item.providerUuid,
                name: row.item.providerUuid
                    ? (providers.get(row.item.providerUuid)?.name ??
                      tl('No provider', 'Без провайдера'))
                    : tl('No provider', 'Без провайдера'),
                rubMinor: 0,
            };
            current.rubMinor += rub;
            byProvider.set(key, current);
            kinds.set(row.item.kind, (kinds.get(row.item.kind) ?? 0) + rub);
        }
        const months = Array.from({ length: 12 }, (_, index) => ({
            month: index + 1,
            byKind: {} as Record<string, number>,
        }));
        for (const row of rows) {
            const bucket = months[localDate(row.paidAt, tz).m - 1];
            if (bucket) {
                bucket.byKind[row.item.kind] =
                    (bucket.byKind[row.item.kind] ?? 0) + num(row.amountRubMinor);
            }
        }
        return {
            period,
            total,
            byProvider: [...byProvider.values()].sort((a, b) => b.rubMinor - a.rubMinor),
            byKind: WAVE_BILLING_KINDS.filter((kind) => kinds.has(kind)).map((kind) => ({
                kind,
                rubMinor: kinds.get(kind) ?? 0,
            })),
            months,
        };
    }

    /** Прогноз: сколько предстоит заплатить — по неделям, по месяцам, до конца года и в год. */
    public async forecast(tzRaw?: string) {
        const tz = validTimeZone(tzRaw, await this.timeZone());
        const now = new Date();
        const active = await this.activeRows();
        const rates = await this.rates.ratesOn(now).catch(() => null);
        const providers = await this.providerMap();
        const { y, m } = localDate(now, tz);
        const yearEnd = periodBounds('year', now, tz).to;
        const horizon = new Date(
            Math.max(
                yearEnd.getTime(),
                localMidnight(y, m + 4, 1, tz).getTime(),
                now.getTime() + 366 * DAY_MS,
            ),
        );
        let rateMissing = false;
        const all: IWaveBillingForecastItem[] = [];
        for (const row of active) {
            const currency = row.currency as TWaveBillingCurrency;
            const rate = rateOf(currency, rates);
            if (rate === null) rateMissing = true;
            for (const occurrence of occurrenceDates(schedule(row), now, horizon)) {
                all.push({
                    itemId: row.id,
                    title: row.title,
                    provider: row.providerUuid
                        ? (providers.get(row.providerUuid)?.name ?? null)
                        : null,
                    date: occurrence.at.toISOString(),
                    overdue: occurrence.overdue,
                    amountMinor: num(row.amountMinor),
                    currency,
                    rubMinor: rate === null ? null : toRubMinor(num(row.amountMinor), rate),
                    auto: row.autoCharge,
                });
            }
        }
        all.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
        const within = (from: Date, to: Date) =>
            all.filter(
                (item) =>
                    Date.parse(item.date) >= from.getTime() && Date.parse(item.date) < to.getTime(),
            );
        const sum = (list: IWaveBillingForecastItem[]) =>
            list.reduce((acc, item) => acc + (item.rubMinor ?? 0), 0);
        const in7 = within(now, new Date(now.getTime() + 7 * DAY_MS));
        const in30 = within(now, new Date(now.getTime() + 30 * DAY_MS));
        const inYear = within(now, yearEnd);
        // В год — нынешний набор оплат, приведённый к году; разовые не входят.
        const perYear = active.reduce((acc, row) => {
            const rate = rateOf(row.currency as TWaveBillingCurrency, rates);
            const times = timesPerYear(row.periodUnit as TWaveBillingPeriodUnit, row.periodCount);
            return rate === null || times === 0
                ? acc
                : acc + Math.round(times * toRubMinor(num(row.amountMinor), rate));
        }, 0);

        // Три календарные недели с понедельника (первая — текущая, с этой минуты).
        const monday = localDate(periodBounds('week', now, tz).from, tz);
        const weeks: {
            from: string;
            items: IWaveBillingForecastItem[];
            rubMinor: number;
            to: string;
        }[] = [];
        for (let i = 0; i < 3; i += 1) {
            const from = localMidnight(monday.y, monday.m, monday.d + i * 7, tz);
            const to = localMidnight(monday.y, monday.m, monday.d + (i + 1) * 7, tz);
            const items = within(i === 0 ? now : from, to);
            weeks.push({
                from: from.toISOString(),
                to: to.toISOString(),
                rubMinor: sum(items),
                items,
            });
        }

        const paidRows = await this.prisma.waveBillingPayment.findMany({
            where: { counted: true, paidAt: { gte: localMidnight(y, m - 3, 1, tz) } },
            select: { amountRubMinor: true, paidAt: true },
        });
        const months: {
            forecastRubMinor: number;
            month: number;
            paidRubMinor: number;
            year: number;
        }[] = [];
        for (let off = -3; off <= 3; off += 1) {
            const from = localMidnight(y, m + off, 1, tz);
            const to = localMidnight(y, m + off + 1, 1, tz);
            const local = localDate(from, tz);
            months.push({
                year: local.y,
                month: local.m,
                paidRubMinor: paidRows
                    .filter((row) => row.paidAt >= from && row.paidAt < to)
                    .reduce((acc, row) => acc + num(row.amountRubMinor), 0),
                forecastRubMinor: to <= now ? 0 : sum(within(from > now ? from : now, to)),
            });
        }
        return {
            next7: { rubMinor: sum(in7), count: in7.length },
            next30: {
                rubMinor: sum(in30),
                count: in30.length,
                auto: in30.filter((item) => item.auto).length,
            },
            restOfYear: { rubMinor: sum(inYear), months: 12 - m + 1 },
            perYearRubMinor: perYear,
            first: all[0] ?? null,
            weeks,
            months,
            rateMissing,
        };
    }

    // ── Перенос из «учёта оплат нод» Ремны ──────────────────────────────────────────────

    public async importAvailable(): Promise<{ available: number }> {
        const imported = await this.importedSet();
        const rows = await this.prisma.infraBillingNodes.findMany({ select: { uuid: true } });
        return { available: rows.filter((row) => !imported.has(row.uuid)).length };
    }

    /**
     * Перенести записи Ремны: сервер, нода, провайдер, срок; сумма — последнее списание у этого провайдера
     * (у Ремны оно без валюты — считаем долларами), период — месяц. Перенесённые запоминаются и второй раз
     * не предлагаются, даже если оплату потом удалили.
     */
    public async importFromRemna(): Promise<{ imported: number }> {
        const imported = await this.importedSet();
        const rows = await this.prisma.infraBillingNodes.findMany({
            include: {
                provider: { select: { name: true } },
                node: { select: { uuid: true, name: true } },
            },
            orderBy: { nextBillingAt: 'asc' },
        });
        const tz = await this.timeZone();
        let count = 0;
        for (const row of rows) {
            if (imported.has(row.uuid)) continue;
            const last = await this.prisma.infraBillingHistory.findFirst({
                where: { providerUuid: row.providerUuid },
                orderBy: { billedAt: 'desc' },
                select: { amount: true },
            });
            await this.prisma.waveBillingItem.create({
                data: {
                    kind: 'server',
                    title: (row.node?.name ?? row.name ?? row.provider.name).slice(0, 120),
                    providerUuid: row.providerUuid,
                    nodes: row.node ? [{ uuid: row.node.uuid, name: row.node.name }] : [],
                    amountMinor: minor(Math.max(0, last?.amount ?? 0)),
                    currency: 'USD',
                    periodUnit: 'month',
                    periodCount: 1,
                    paidUntil: row.nextBillingAt,
                    billingDay: localDate(row.nextBillingAt, tz).d,
                    billingTimeZone: tz,
                },
            });
            imported.add(row.uuid);
            count += 1;
        }
        if (count > 0) {
            await this.prisma.waveSetting.upsert({
                where: { key: IMPORTED_KEY },
                create: { key: IMPORTED_KEY, value: [...imported] },
                update: { value: [...imported] },
            });
        }
        return { imported: count };
    }

    // ── Провайдеры ─────────────────────────────────────────────────────────────────────

    public async providers() {
        const [rows, counts, notes] = await Promise.all([
            this.prisma.infraProviders.findMany({
                orderBy: { name: 'asc' },
                include: {
                    nodes: {
                        select: { uuid: true, name: true, countryCode: true },
                        orderBy: { viewPosition: 'asc' },
                    },
                },
            }),
            this.prisma.waveBillingItem.groupBy({
                by: ['providerUuid'],
                where: { archivedAt: null, providerUuid: { not: null } },
                _count: { _all: true },
            }),
            this.providerNotes(),
        ]);
        const itemCount = new Map(counts.map((row) => [row.providerUuid, row._count._all]));
        return {
            items: rows.map((row) => ({
                uuid: row.uuid,
                name: row.name,
                faviconLink: row.faviconLink,
                loginUrl: row.loginUrl,
                nodes: row.nodes,
                items: itemCount.get(row.uuid) ?? 0,
                note: notes[row.uuid] ?? null,
            })),
        };
    }

    public async providerName(uuid: string): Promise<null | string> {
        const row = await this.prisma.infraProviders.findUnique({
            where: { uuid },
            select: { name: true },
        });
        return row?.name ?? null;
    }

    public async setProviderNote(uuid: string, note: null | string): Promise<void> {
        if (!(await this.providerName(uuid)))
            throw new NotFoundException(tl('Provider not found', 'Провайдер не найден'));
        const notes = await this.providerNotes();
        if (note) notes[uuid] = note;
        else delete notes[uuid];
        await this.prisma.waveSetting.upsert({
            where: { key: NOTES_KEY },
            create: { key: NOTES_KEY, value: notes },
            update: { value: notes },
        });
    }

    // ── Для фоновой задачи и журнала ───────────────────────────────────────────────────

    public async itemTitle(id: string): Promise<null | string> {
        const row = await this.prisma.waveBillingItem.findUnique({
            where: { id },
            select: { title: true },
        });
        return row?.title ?? null;
    }

    /** Автоплатёж: в срок продлеваем на период и учитываем сумму карточки. */
    public async runAutoCharge(now = new Date()): Promise<number> {
        const due = await this.prisma.waveBillingItem.findMany({
            where: {
                archivedAt: null,
                autoCharge: true,
                periodUnit: { not: 'once' },
                paidUntil: { lte: now },
            },
        });
        let count = 0;
        for (const row of due) {
            // Просрочка больше периода — панель не выдумывает пропущенные оплаты: автоплатёж выключается.
            if (autoChargeIsStale(schedule(row), now)) {
                await this.prisma.waveBillingItem.update({
                    where: { id: row.id },
                    data: { autoCharge: false },
                });
                this.logger.log(
                    `Billing: auto-charge turned off for "${row.title}" — overdue too long`,
                );
                continue;
            }
            const to = extendTarget(schedule(row), { period: true });
            if (!to) continue;
            try {
                await this.recordExtend(
                    row,
                    to,
                    true,
                    num(row.amountMinor),
                    WAVE_AUTO_CHARGE_ACTOR,
                    now,
                );
                count += 1;
            } catch (error) {
                this.logger.warn(
                    `Billing auto-charge "${row.title}": ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
        return count;
    }

    /** Досчитать рубли у оплат, записанных без курса (ЦБ был недоступен). */
    public async fillMissingRates(): Promise<number> {
        const rows = await this.prisma.waveBillingPayment.findMany({
            where: { rate: 0, currency: { not: 'RUB' } },
            take: 50,
        });
        let count = 0;
        for (const row of rows) {
            const rate = await this.rates.rate(row.currency as TWaveBillingCurrency, row.paidAt);
            if (rate === null) continue;
            await this.prisma.waveBillingPayment.update({
                where: { id: row.id },
                data: {
                    rate,
                    amountRubMinor: row.counted ? toRubMinor(num(row.amountMinor), rate) : 0,
                },
            });
            count += 1;
        }
        return count;
    }

    /** Оплаты для напоминаний: не архив, без автоплатежа, срок в ближайшие 60 дней. */
    public async reminderCandidates(now: Date): Promise<WaveBillingItem[]> {
        return this.prisma.waveBillingItem.findMany({
            where: {
                archivedAt: null,
                autoCharge: false,
                paidUntil: { lte: new Date(now.getTime() + 60 * DAY_MS) },
            },
            orderBy: { paidUntil: 'asc' },
        });
    }

    public async markNotified(id: string, state: 'overdue' | 'soon', at: Date): Promise<void> {
        await this.prisma.waveBillingItem.update({
            where: { id },
            data: { notifiedState: state, notifiedAt: at },
        });
    }

    public async providerMap(): Promise<Map<string, IWaveBillingProvider>> {
        const rows = await this.prisma.infraProviders.findMany({
            select: { uuid: true, name: true, faviconLink: true, loginUrl: true },
        });
        return new Map(rows.map((row) => [row.uuid, row]));
    }

    public refs(row: WaveBillingItem): INodeRef[] {
        return nodeRefs(row.nodes);
    }

    // ── Внутреннее ─────────────────────────────────────────────────────────────────────

    private async findRow(id: string): Promise<WaveBillingItem> {
        const row = await this.prisma.waveBillingItem.findUnique({ where: { id } });
        if (!row) throw new NotFoundException(tl('Payment not found', 'Оплата не найдена'));
        return row;
    }

    private async findPayment(id: string): Promise<WaveBillingPayment> {
        const row = await this.prisma.waveBillingPayment.findUnique({ where: { id } });
        if (!row)
            throw new NotFoundException(tl('Payment record not found', 'Запись оплаты не найдена'));
        return row;
    }

    private async activeRows(): Promise<WaveBillingItem[]> {
        return this.prisma.waveBillingItem.findMany({
            where: { archivedAt: null },
            orderBy: { paidUntil: 'asc' },
        });
    }

    private async context(rows: WaveBillingItem[]): Promise<IContext> {
        const nodeUuids = [
            ...new Set(rows.flatMap((row) => nodeRefs(row.nodes).map((n) => n.uuid))),
        ];
        const [providers, nodes, rates] = await Promise.all([
            this.providerMap(),
            nodeUuids.length
                ? this.prisma.nodes.findMany({
                      where: { uuid: { in: nodeUuids } },
                      select: { uuid: true, name: true },
                  })
                : Promise.resolve([]),
            // Списки не ждут ЦБ: курс — из кэша (сегодняшний получает фоновая задача).
            this.rates.ratesOn(new Date(), { fetch: false }).catch(() => null),
        ]);
        return {
            providers,
            nodes: new Map(nodes.map((node) => [node.uuid, node.name])),
            rates,
        };
    }

    private toDto(row: WaveBillingItem, ctx: IContext, now: Date): IWaveBillingItem {
        const currency = row.currency as TWaveBillingCurrency;
        const rate = rateOf(currency, ctx.rates);
        const amountMinor = num(row.amountMinor);
        return {
            id: row.id,
            kind: row.kind as TWaveBillingKind,
            title: row.title,
            providerUuid: row.providerUuid,
            provider: row.providerUuid ? (ctx.providers.get(row.providerUuid) ?? null) : null,
            nodes: nodeRefs(row.nodes).map((ref) => {
                const live = ctx.nodes.get(ref.uuid);
                return { uuid: ref.uuid, name: live ?? ref.name, exists: live !== undefined };
            }),
            domain: row.domain,
            amountMinor,
            currency,
            periodUnit: row.periodUnit as TWaveBillingPeriodUnit,
            periodCount: row.periodCount,
            paidUntil: row.paidUntil.toISOString(),
            billingDay: row.billingDay,
            billingTimeZone: row.billingTimeZone,
            autoCharge: row.autoCharge,
            remindDays: row.remindDays,
            note: row.note,
            archivedAt: row.archivedAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
            dueState: dueStateOf(row, now),
            amountRubTodayMinor: rate === null ? null : toRubMinor(amountMinor, rate),
        };
    }

    private paymentDto(row: WaveBillingPayment, undoable: boolean): IWaveBillingPayment {
        return {
            id: row.id,
            itemId: row.itemId,
            paidAt: row.paidAt.toISOString(),
            counted: row.counted,
            amountMinor: num(row.amountMinor),
            currency: row.currency as TWaveBillingCurrency,
            rate: row.rate,
            amountRubMinor: num(row.amountRubMinor),
            extendedFrom: row.extendedFrom.toISOString(),
            extendedTo: row.extendedTo.toISOString(),
            actor: row.actor,
            undoable,
        };
    }

    /** Поля оплаты из формы: ноды и провайдер проверяются, имена нод берутся из панели. */
    private async values(body: TWaveBillingUpsert, before: null | WaveBillingItem) {
        const prior = before ? nodeRefs(before.nodes) : [];
        const uuids = [...new Set(body.nodeUuids)];
        const found = uuids.length
            ? await this.prisma.nodes.findMany({
                  where: { uuid: { in: uuids } },
                  select: { uuid: true, name: true },
              })
            : [];
        const nodes = uuids.map((uuid) => {
            const live = found.find((node) => node.uuid === uuid);
            const old = prior.find((ref) => ref.uuid === uuid);
            if (!live && !old)
                throw new BadRequestException(
                    tl('Node not found — refresh the page', 'Нода не найдена — обновите страницу'),
                );
            return { uuid, name: live?.name ?? old?.name ?? '' };
        });
        if (body.providerUuid && body.providerUuid !== before?.providerUuid) {
            if (!(await this.providerName(body.providerUuid))) {
                throw new BadRequestException(
                    tl(
                        'Provider not found — refresh the page',
                        'Провайдер не найден — обновите страницу',
                    ),
                );
            }
        }
        const paidUntil = new Date(body.paidUntil);
        const paidUntilChanged = !before || before.paidUntil.getTime() !== paidUntil.getTime();
        const timeZone = paidUntilChanged ? await this.timeZone() : before.billingTimeZone;
        const once = body.periodUnit === 'once';
        const values = {
            kind: body.kind,
            title: body.title,
            providerUuid: body.providerUuid,
            nodes,
            domain: body.domain || null,
            amountMinor: minor(body.amount),
            currency: body.currency,
            periodUnit: body.periodUnit,
            periodCount: once ? 1 : body.periodCount,
            paidUntil,
            billingDay: paidUntilChanged
                ? localDate(paidUntil, timeZone).d
                : (before?.billingDay ?? localDate(paidUntil, timeZone).d),
            billingTimeZone: timeZone,
            autoCharge: once ? false : body.autoCharge,
            remindDays: body.remindDays,
            note: body.note || null,
        };
        if (
            values.autoCharge &&
            autoChargeIsStale(
                {
                    paidUntil,
                    periodUnit: values.periodUnit,
                    periodCount: values.periodCount,
                    billingDay: values.billingDay,
                    billingTimeZone: timeZone,
                },
                new Date(),
            )
        ) {
            values.autoCharge = false;
        }
        return values;
    }

    /** Записать продление. Сумма в рублях — по курсу ЦБ на день оплаты; нет курса — досчитает фоновая задача. */
    private async recordExtend(
        row: WaveBillingItem,
        to: Date,
        counted: boolean,
        amountMinor: number,
        actor: null | string,
        paidAt = new Date(),
    ): Promise<WaveBillingPayment> {
        const currency = row.currency as TWaveBillingCurrency;
        const rate = await this.rates.rate(currency, paidAt);
        return this.prisma.$transaction(async (tx) => {
            // Срок с прошлого чтения не менялся — иначе два продления наложились бы.
            const updated = await tx.waveBillingItem.updateMany({
                where: { id: row.id, paidUntil: row.paidUntil },
                data: { paidUntil: to, notifiedState: null, notifiedAt: null },
            });
            if (updated.count === 0) {
                throw new ConflictException(
                    tl(
                        'The date has already changed in another request — refresh the page',
                        'Срок уже изменился в другом запросе — обновите страницу',
                    ),
                );
            }
            return tx.waveBillingPayment.create({
                data: {
                    itemId: row.id,
                    paidAt,
                    counted,
                    amountMinor: counted ? amountMinor : 0,
                    currency,
                    rate: rate ?? 0,
                    amountRubMinor: counted && rate !== null ? toRubMinor(amountMinor, rate) : 0,
                    extendedFrom: row.paidUntil,
                    extendedTo: to,
                    actor,
                },
            });
        });
    }

    private async total(
        from: Date,
        to: Date,
        active: WaveBillingItem[],
        now: Date,
        rates: IWaveDayRates | null,
    ): Promise<IWaveBillingTotal> {
        const rows = await this.prisma.waveBillingPayment.findMany({
            where: { counted: true, paidAt: { gte: from, lt: to } },
            select: { amountMinor: true, amountRubMinor: true, currency: true },
        });
        const byCurrency = new Map<TWaveBillingCurrency, number>();
        let spent = 0;
        for (const row of rows) {
            spent += num(row.amountRubMinor);
            const currency = row.currency as TWaveBillingCurrency;
            byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + num(row.amountMinor));
        }
        // Ожидается: оставшиеся сроки до конца периода по сегодняшнему курсу.
        let expected = 0;
        const start = now > from ? now : from;
        if (start < to) {
            for (const row of active) {
                const n = occurrencesUntil(schedule(row), start, to);
                const rate = rateOf(row.currency as TWaveBillingCurrency, rates);
                if (n > 0 && rate) expected += n * toRubMinor(num(row.amountMinor), rate);
            }
        }
        return {
            spentRubMinor: spent,
            payments: rows.length,
            byCurrency: [...byCurrency].map(([currency, amountMinor]) => ({
                currency,
                amountMinor,
            })),
            expectedRubMinor: expected,
            from: from.toISOString(),
            to: to.toISOString(),
        };
    }

    private async importedSet(): Promise<Set<string>> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: IMPORTED_KEY } });
        return new Set(
            Array.isArray(row?.value)
                ? row.value.filter((id): id is string => typeof id === 'string')
                : [],
        );
    }

    private async providerNotes(): Promise<Record<string, string>> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: NOTES_KEY } });
        const value = row?.value;
        return value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(
                  Object.entries(value).filter(
                      (entry): entry is [string, string] => typeof entry[1] === 'string',
                  ),
              )
            : {};
    }
}
