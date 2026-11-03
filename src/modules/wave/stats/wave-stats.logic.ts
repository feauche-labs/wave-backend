/**
 * Wave: расчёты статистики главной (как в nodeservice) — окна пика и тишины, простой по событиям, запас нод.
 * Чистые функции: на входе цифры, на выходе цифры.
 */

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
/** Окно пика и тишины, часы. */
const WINDOW_HOURS = 4;

/** Безопасные пределы: дальше нода начинает тормозить. Процессор — нагрузка на ядро (1,0 на ядро = 100 %). */
export const CAPACITY_LIMITS = { cpu: 80, ram: 85, channel: 90 } as const;
/** История, по которой считается запас, дни. */
export const CAPACITY_DAYS = 14;
/** Ноду с меньшим пиком не считаем: при такой нагрузке запас не измерить. */
const CAPACITY_MIN_USERS = 30;
/** Замеров в загруженные часы нужно хотя бы столько (корзины по 15 минут — это три часа). */
const MIN_BUSY_POINTS = 12;

export type TCapacityResource = keyof typeof CAPACITY_LIMITS;

/** Четыре часа подряд (через полночь тоже) с наибольшей или наименьшей суммой средних по часам. */
export function hourWindow(hourly: Array<null | number>, best: 'max' | 'min') {
    // Онлайна не было вовсе — ни пика, ни тишины нет.
    if (!hourly.some((value) => value !== null && value > 0)) return null;
    let pick: null | { from: number; sum: number } = null;
    for (let from = 0; from < 24; from += 1) {
        const cells = Array.from({ length: WINDOW_HOURS }, (_, i) => hourly[(from + i) % 24]);
        if (cells.some((value) => value === null || value === undefined)) continue;
        const sum = cells.reduce<number>((total, value) => total + (value ?? 0), 0);
        if (!pick || (best === 'max' ? sum > pick.sum : sum < pick.sum)) pick = { from, sum };
    }
    return pick ? { from: pick.from, to: (pick.from + WINDOW_HOURS) % 24 } : null;
}

/**
 * Простой внутри периода, мс: время событий одной ноды объединяется (три события за один час — это час), затем
 * складывается по нодам. Открытое событие длится до конца периода.
 */
export function downtimeWithin(
    rows: Array<{ node: null | string; openedAt: number; resolvedAt: null | number }>,
    from: number,
    to: number,
): number {
    const byNode = new Map<string, Array<[number, number]>>();
    rows.forEach((row, index) => {
        const start = Math.max(row.openedAt, from);
        const end = Math.min(row.resolvedAt ?? to, to);
        if (end <= start) return;
        const key = row.node ?? `none:${index}`;
        byNode.set(key, [...(byNode.get(key) ?? []), [start, end]]);
    });
    let total = 0;
    for (const spans of byNode.values()) {
        spans.sort((a, b) => a[0] - b[0]);
        let [curStart, curEnd] = spans[0] ?? [0, 0];
        for (const [start, end] of spans.slice(1)) {
            if (start <= curEnd) curEnd = Math.max(curEnd, end);
            else {
                total += curEnd - curStart;
                [curStart, curEnd] = [start, end];
            }
        }
        total += curEnd - curStart;
    }
    return total;
}

/** Одиночная пустая точка между двумя заполненными — среднее соседей (пропущенный замер, а не провал). */
export function bridgeSingleGaps(values: Array<null | number>): Array<null | number> {
    return values.map((value, index) => {
        if (value !== null) return value;
        const prev = values[index - 1];
        const next = values[index + 1];
        return prev !== null && prev !== undefined && next !== null && next !== undefined
            ? (prev + next) / 2
            : null;
    });
}

/** «2026-10-13» — дата момента в поясе. */
export function localDate(t: number, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(t);
}

/** Начало суток `date` в поясе, мс (с учётом перехода на летнее время). */
export function localDayStart(date: string, timeZone: string): number {
    const offset = (t: number) => {
        const parts = Object.fromEntries(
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
                .formatToParts(t)
                .map((part) => [part.type, part.value]),
        );
        const n = (key: string) => Number(parts[key] ?? 0);
        return (
            Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - t
        );
    };
    const guess = Date.parse(`${date}T00:00:00Z`);
    return guess - offset(guess - offset(guess));
}

/** Даты с `first` по `last` включительно. */
export function datesBetween(first: string, last: string): string[] {
    const out: string[] = [];
    for (
        let t = Date.parse(`${first}T12:00:00Z`);
        t <= Date.parse(`${last}T12:00:00Z`);
        t += DAY_MS
    )
        out.push(new Date(t).toISOString().slice(0, 10));
    return out;
}

/** «Обычный» онлайн округляется до шагов по 1, 10 или 100 — точнее он всё равно не бывает. */
export function roundTypical(value: number): number {
    const step = value >= 1000 ? 100 : value >= 100 ? 10 : 1;
    return Math.round(value / step) * step;
}

export interface ICapacityPoint {
    load: null | number;
    online: null | number;
    ram: null | number;
    rx: null | number;
    t: number;
    tx: null | number;
}

export interface ICapacityEstimate {
    bottleneck: null | TCapacityResource;
    channel: null | number;
    cpu: null | number;
    days: number;
    extra: null | number;
    peakOnline: null | number;
    preliminary: boolean;
    ram: null | number;
    skipped: 'collecting' | 'disabled' | 'idle' | null;
}

const skippedEstimate = (
    reason: NonNullable<ICapacityEstimate['skipped']>,
    peak: null | number,
    days = 0,
): ICapacityEstimate => ({
    peakOnline: peak,
    cpu: null,
    ram: null,
    channel: null,
    extra: null,
    bottleneck: null,
    preliminary: false,
    skipped: reason,
    days,
});

/**
 * Загрузка ресурса от онлайна: прямая y = a + b·x по замерам загруженных часов. a — то, что нода тратит без
 * пользователей, b — на каждого пользователя. Если загрузка с онлайном не растёт (b ≤ 0), считаем её
 * пропорциональной онлайну — это осторожнее: запас выходит меньше.
 */
function fitLine(pairs: Array<[number, number]>, peak: number) {
    const n = pairs.length;
    const mx = pairs.reduce((sum, [x]) => sum + x, 0) / n;
    const my = pairs.reduce((sum, [, y]) => sum + y, 0) / n;
    let sxy = 0;
    let sxx = 0;
    for (const [x, y] of pairs) {
        sxy += (x - mx) * (y - my);
        sxx += (x - mx) ** 2;
    }
    const b = sxx > 0 ? sxy / sxx : 0;
    const a = my - b * mx;
    if (b > 0 && a + b * peak > 0)
        return { atPeak: a + b * peak, users: (limit: number) => (limit - a) / b };
    const top = [...pairs].sort((p, q) => q[0] - p[0]).slice(0, Math.max(3, Math.ceil(n / 10)));
    const perUser = top.reduce((sum, [x, y]) => sum + y / x, 0) / top.length;
    return {
        atPeak: perUser * peak,
        users: (limit: number) => (perUser > 0 ? limit / perUser : Number.POSITIVE_INFINITY),
    };
}

/**
 * Запас ноды: сколько пользователей она выдержит сверх пика, пока процессор (нагрузка на ядро), память или канал не
 * дойдут до безопасного предела. Без ширины канала и при истории меньше трёх дней расчёт предварительный.
 */
export function estimateCapacity(
    points: ICapacityPoint[],
    node: { channelMbps: null | number; cores: null | number; disabled: boolean },
): ICapacityEstimate {
    const online = points.filter(
        (point): point is ICapacityPoint & { online: number } => point.online !== null,
    );
    const peak = online.length ? Math.max(...online.map((point) => point.online)) : null;
    const shown = peak === null ? null : Math.round(peak);
    if (node.disabled) return skippedEstimate('disabled', shown);
    if (peak === null || peak < CAPACITY_MIN_USERS) return skippedEstimate('idle', shown);
    const busy = online.filter((point) => point.online >= Math.max(CAPACITY_MIN_USERS, peak * 0.3));
    const days = new Set(busy.map((point) => new Date(point.t).toISOString().slice(0, 10))).size;
    if (busy.length < MIN_BUSY_POINTS) return skippedEstimate('collecting', shown, days);

    const value: Record<TCapacityResource, (point: ICapacityPoint) => null | number> = {
        cpu: (point) =>
            node.cores && point.load !== null ? (point.load / node.cores) * 100 : null,
        ram: (point) => point.ram,
        // Канал дуплексный: предел у каждого направления свой — берём большее из приёма и отдачи.
        channel: (point) =>
            node.channelMbps && point.rx !== null && point.tx !== null
                ? ((Math.max(point.rx, point.tx) * 8) / 1e6 / node.channelMbps) * 100
                : null,
    };
    const load: Partial<Record<TCapacityResource, number>> = {};
    const users: Partial<Record<TCapacityResource, number>> = {};
    for (const resource of ['cpu', 'ram', 'channel'] as const) {
        const pairs = busy.flatMap((point): Array<[number, number]> => {
            const v = value[resource](point);
            return v === null ? [] : [[point.online, v]];
        });
        if (pairs.length < MIN_BUSY_POINTS) continue;
        const fit = fitLine(pairs, peak);
        load[resource] = fit.atPeak;
        users[resource] = fit.users(CAPACITY_LIMITS[resource]);
    }
    const ranked = (Object.entries(users) as Array<[TCapacityResource, number]>).sort(
        (x, y) => x[1] - y[1],
    );
    const first = ranked[0];
    const round = (x: number | undefined) => (x === undefined ? null : Math.round(x * 10) / 10);
    return {
        peakOnline: Math.round(peak),
        cpu: round(load.cpu),
        ram: round(load.ram),
        channel: round(load.channel),
        // Вниз до десятков: точнее эта оценка всё равно не бывает.
        extra:
            first && Number.isFinite(first[1])
                ? Math.max(0, Math.floor((first[1] - peak) / 10 + 1e-6) * 10)
                : null,
        bottleneck: first && Number.isFinite(first[1]) ? first[0] : null,
        preliminary: load.channel === undefined || days < 3,
        skipped: null,
        days,
    };
}
