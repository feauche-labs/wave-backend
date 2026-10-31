import { waveLanguage } from '../wave-language';

/**
 * Wave: биллинг — чистая логика (без базы): сроки, периоды, календарные границы, прогноз, деньги словами.
 * Перенесено из nodeservice (packages/shared/src/billing.ts, apps/api/src/modules/billing/billing.logic.ts).
 * Деньги — целые копейки/центы (minor), чтобы не было ошибок округления.
 */

export const WAVE_BILLING_KINDS = ['server', 'rent', 'domain', 'cert', 'other'] as const;
export type TWaveBillingKind = (typeof WAVE_BILLING_KINDS)[number];

export const WAVE_BILLING_CURRENCIES = ['RUB', 'USD', 'EUR'] as const;
export type TWaveBillingCurrency = (typeof WAVE_BILLING_CURRENCIES)[number];

export const WAVE_BILLING_PERIOD_UNITS = ['day', 'week', 'month', 'year', 'once'] as const;
export type TWaveBillingPeriodUnit = (typeof WAVE_BILLING_PERIOD_UNITS)[number];

export const WAVE_BILLING_STAT_PERIODS = ['day', 'week', 'month', 'year'] as const;
export type TWaveBillingStatPeriod = (typeof WAVE_BILLING_STAT_PERIODS)[number];

export type TWaveBillingDueState = 'archived' | 'ok' | 'overdue' | 'soon' | 'today';

const DAY_MS = 86_400_000;
/** «Скоро» — меньше трёх суток до срока (если в оплате не задано своё «напомнить за»). */
export const SOON_DAYS_DEFAULT = 3;

const ru = () => waveLanguage() === 'ru';

export const validTimeZone = (tz: null | string | undefined, fallback = 'UTC'): string => {
    if (!tz) return fallback;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return tz;
    } catch {
        return fallback;
    }
};

interface IZoned {
    d: number;
    h: number;
    m: number;
    min: number;
    s: number;
    y: number;
}

function zonedParts(at: Date, timeZone: string): IZoned {
    try {
        const p = Object.fromEntries(
            new Intl.DateTimeFormat('en-US', {
                timeZone,
                hourCycle: 'h23',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
            })
                .formatToParts(at)
                .map((x) => [x.type, x.value]),
        );
        const n = (key: string) => Number(p[key] ?? 0);
        return {
            y: n('year'),
            m: n('month'),
            d: n('day'),
            h: n('hour'),
            min: n('minute'),
            s: n('second'),
        };
    } catch {
        return {
            y: at.getUTCFullYear(),
            m: at.getUTCMonth() + 1,
            d: at.getUTCDate(),
            h: at.getUTCHours(),
            min: at.getUTCMinutes(),
            s: at.getUTCSeconds(),
        };
    }
}

/** Смещение пояса в момент `at`, мс (Омск → +6 ч). Неизвестный пояс — как UTC. */
function tzOffset(at: Date, timeZone: string): number {
    const z = zonedParts(at, timeZone);
    return Date.UTC(z.y, z.m - 1, z.d, z.h, z.min, z.s) - Math.floor(at.getTime() / 1000) * 1000;
}

function zonedMoment(p: IZoned, ms: number, timeZone: string): Date {
    const wall = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s, ms);
    const first = wall - tzOffset(new Date(wall), timeZone);
    return new Date(wall - tzOffset(new Date(first), timeZone));
}

/** Следующая дата по местному календарю; `billingDay` сохраняет 29–31 число после февраля. */
export function addBillingPeriod(
    from: Date,
    unit: TWaveBillingPeriodUnit,
    count: number,
    timeZone = 'UTC',
    billingDay?: null | number,
): Date {
    const p = zonedParts(from, timeZone);
    if (unit === 'day' || unit === 'week') {
        const shifted = new Date(Date.UTC(p.y, p.m - 1, p.d + count * (unit === 'week' ? 7 : 1)));
        return zonedMoment(
            {
                ...p,
                y: shifted.getUTCFullYear(),
                m: shifted.getUTCMonth() + 1,
                d: shifted.getUTCDate(),
            },
            from.getUTCMilliseconds(),
            timeZone,
        );
    }
    if (unit === 'month' || unit === 'year') {
        const months = unit === 'month' ? count : 12 * count;
        const target = new Date(Date.UTC(p.y, p.m - 1 + months, 1));
        const last = new Date(
            Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
        ).getUTCDate();
        return zonedMoment(
            {
                ...p,
                y: target.getUTCFullYear(),
                m: target.getUTCMonth() + 1,
                d: Math.min(billingDay ?? p.d, last),
            },
            from.getUTCMilliseconds(),
            timeZone,
        );
    }
    return new Date(from);
}

/** Местная дата момента: { y, m (1–12), d, wd (1 — понедельник … 7) }. */
export function localDate(
    at: Date,
    timeZone: string,
): { d: number; m: number; wd: number; y: number } {
    const l = new Date(at.getTime() + tzOffset(at, timeZone));
    return {
        y: l.getUTCFullYear(),
        m: l.getUTCMonth() + 1,
        d: l.getUTCDate(),
        wd: ((l.getUTCDay() + 6) % 7) + 1,
    };
}

/** Полночь местной даты как момент UTC (с поправкой на переход времени). */
export function localMidnight(y: number, m: number, d: number, timeZone: string): Date {
    const guess = Date.UTC(y, m - 1, d);
    const first = guess - tzOffset(new Date(guess), timeZone);
    return new Date(guess - tzOffset(new Date(first), timeZone));
}

/** Календарные границы [from, to): день; неделя с понедельника; месяц с 1-го; год с 1 января. */
export function periodBounds(
    period: TWaveBillingStatPeriod,
    now: Date,
    timeZone: string,
): { from: Date; to: Date } {
    const { y, m, d, wd } = localDate(now, timeZone);
    if (period === 'day') {
        return {
            from: localMidnight(y, m, d, timeZone),
            to: localMidnight(y, m, d + 1, timeZone),
        };
    }
    if (period === 'week') {
        return {
            from: localMidnight(y, m, d - wd + 1, timeZone),
            to: localMidnight(y, m, d - wd + 8, timeZone),
        };
    }
    if (period === 'month') {
        return {
            from: localMidnight(y, m, 1, timeZone),
            to: localMidnight(y, m + 1, 1, timeZone),
        };
    }
    return { from: localMidnight(y, 1, 1, timeZone), to: localMidnight(y + 1, 1, 1, timeZone) };
}

/** Состояние срока: просрочено / сегодня (меньше суток) / скоро / нормально / архив. */
export function dueStateOf(
    item: { archivedAt: Date | null; paidUntil: Date; remindDays?: null | number },
    now: Date,
): TWaveBillingDueState {
    if (item.archivedAt) return 'archived';
    const left = item.paidUntil.getTime() - now.getTime();
    if (left <= 0) return 'overdue';
    if (left < DAY_MS) return 'today';
    if (left < (item.remindDays ?? SOON_DAYS_DEFAULT) * DAY_MS) return 'soon';
    return 'ok';
}

export interface IWaveBillingSchedule {
    billingDay: null | number;
    billingTimeZone: string;
    paidUntil: Date;
    periodCount: number;
    periodUnit: TWaveBillingPeriodUnit;
}

const next = (item: IWaveBillingSchedule, from: Date) =>
    addBillingPeriod(
        from,
        item.periodUnit,
        item.periodCount,
        item.billingTimeZone,
        item.billingDay,
    );

/**
 * Даты будущих оплат в [from, to): просроченная — один раз «сейчас» (from), дальше по периоду. Разовая —
 * не больше одного раза. Ограничение — на случай «каждый день» на год.
 */
export function occurrenceDates(
    item: IWaveBillingSchedule,
    from: Date,
    to: Date,
    cap = 400,
): { at: Date; overdue: boolean }[] {
    const out: { at: Date; overdue: boolean }[] = [];
    let d = item.paidUntil;
    if (d < from) {
        out.push({ at: from, overdue: true });
        if (item.periodUnit === 'once') return out;
        while (d < from && out.length < cap) d = next(item, d);
    }
    while (d < to && out.length < cap) {
        out.push({ at: d, overdue: false });
        if (item.periodUnit === 'once') break;
        d = next(item, d);
    }
    return out;
}

/** Сколько раз оплата понадобится в [from, to): просроченная — один раз (долг), дальше по периоду. */
export const occurrencesUntil = (item: IWaveBillingSchedule, from: Date, to: Date): number =>
    occurrenceDates(item, from, to).length;

/** Новая дата «оплачено до» для продления — от текущей даты карточки, не от сегодня. */
export function extendTarget(
    item: IWaveBillingSchedule,
    req: { days?: number; period?: boolean; until?: string },
): Date | null {
    if (req.until) return new Date(req.until);
    if (req.days) return new Date(item.paidUntil.getTime() + req.days * DAY_MS);
    if (req.period && item.periodUnit !== 'once') return next(item, item.paidUntil);
    return null;
}

/** Автоплатёж не имитирует платежи за пропущенные периоды: такую оплату нужно сверить вручную. */
export function autoChargeIsStale(item: IWaveBillingSchedule, now: Date): boolean {
    if (item.periodUnit === 'once' || item.paidUntil > now) return false;
    return next(item, item.paidUntil) <= now;
}

/** Рубли по курсу в копейках: 4.51 € (451) × 103.7 = 46 769. */
export const toRubMinor = (amountMinor: number, rate: number): number =>
    Math.round(amountMinor * rate);

/** Сколько раз в год платится оплата с таким периодом; разовая — 0. */
export function timesPerYear(unit: TWaveBillingPeriodUnit, count: number): number {
    if (unit === 'once') return 0;
    const perUnit = unit === 'day' ? 365 : unit === 'week' ? 52 : unit === 'month' ? 12 : 1;
    return perUnit / count;
}

// ── Слова ─────────────────────────────────────────────────────────────────────────

const plural = (n: number, forms: [string, string, string]) => {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
};

const en = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** «каждые 3 дня», «раз в месяц», «каждые 2 года», «разово». */
export function billingPeriodLabel(unit: TWaveBillingPeriodUnit, count: number): string {
    if (!ru()) {
        if (unit === 'once') return 'one-time';
        if (count === 1) return unit === 'day' ? 'every day' : `every ${unit}`;
        return `every ${en(count, unit)}`;
    }
    if (unit === 'once') return 'разово';
    const f: Record<Exclude<TWaveBillingPeriodUnit, 'once'>, [string, string, string]> = {
        day: ['день', 'дня', 'дней'],
        week: ['неделю', 'недели', 'недель'],
        month: ['месяц', 'месяца', 'месяцев'],
        year: ['год', 'года', 'лет'],
    };
    if (count === 1) return unit === 'day' ? 'каждый день' : `раз в ${f[unit][0]}`;
    return `каждые ${count} ${plural(count, f[unit])}`;
}

/** «через 2 дня», «через 40 минут», «просрочено на 3 дня». */
export function billingDueInWords(paidUntil: Date, now: Date): string {
    const ms = paidUntil.getTime() - now.getTime();
    const days = Math.floor(Math.abs(ms) / DAY_MS);
    const hours = Math.floor(Math.abs(ms) / 3_600_000);
    const minutes = Math.floor(Math.abs(ms) / 60_000);
    // В будущее округляем: «через 1 день 23 часа» — это «через 2 дня».
    const ahead = Math.max(1, Math.round(ms / DAY_MS));
    if (!ru()) {
        if (ms <= 0) {
            if (days >= 1) return `overdue by ${en(days, 'day')}`;
            if (hours >= 1) return `overdue by ${en(hours, 'hour')}`;
            return minutes >= 1 ? `overdue by ${en(minutes, 'minute')}` : 'just overdue';
        }
        if (ms >= 20 * 3_600_000) return `in ${en(ahead, 'day')}`;
        if (hours >= 1) return `in ${en(hours, 'hour')}`;
        return minutes >= 1 ? `in ${en(minutes, 'minute')}` : 'in less than a minute';
    }
    const day = (n: number) => plural(n, ['день', 'дня', 'дней']);
    const hour = (n: number) => plural(n, ['час', 'часа', 'часов']);
    const minute = (n: number) => plural(n, ['минуту', 'минуты', 'минут']);
    if (ms <= 0) {
        if (days >= 1) return `просрочено на ${days} ${day(days)}`;
        if (hours >= 1) return `просрочено на ${hours} ${hour(hours)}`;
        return minutes >= 1
            ? `просрочено на ${minutes} ${minute(minutes)}`
            : 'просрочено только что';
    }
    if (ms >= 20 * 3_600_000) return `через ${ahead} ${day(ahead)}`;
    if (hours >= 1) return `через ${hours} ${hour(hours)}`;
    return minutes >= 1 ? `через ${minutes} ${minute(minutes)}` : 'меньше чем через минуту';
}

const SIGN: Record<TWaveBillingCurrency, string> = { RUB: '₽', USD: '$', EUR: '€' };

/** Сумма из копеек: «1 290 ₽», «€9.50», «$6». */
export function formatMoney(minor: number, currency: TWaveBillingCurrency): string {
    const v = minor / 100;
    const opts = { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 };
    if (currency === 'RUB') return `${v.toLocaleString('ru-RU', opts)} ₽`;
    return `${SIGN[currency]}${v.toLocaleString('en-US', opts)}`;
}

/** Рубли целыми: итоги и суммы «≈» по курсу — копейки там только мешают. */
export const formatRub = (minor: number): string =>
    formatMoney(Math.round(minor / 100) * 100, 'RUB');
