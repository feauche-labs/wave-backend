import dayjs, { Dayjs } from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);
dayjs.extend(timezone);

/** Настройки копий (wave_settings «backup.settings»). Время — по часам того, кто настраивал (timezone). */
export interface IWaveBackupSettings {
    /** Отдельный чат для копий «-100…[:тема]»; null — тот же, что для уведомлений. */
    chat: string | null;
    enabled: boolean;
    everyHours: number;
    frequency: 'day' | 'hours' | 'week';
    keep: number;
    /** Пароль копий, зашифрованный ключом из APP_SECRET; null — без пароля. */
    password: { enc: string } | null;
    time: string;
    timezone: string;
    toTelegram: boolean;
    /** 1 — понедельник … 7 — воскресенье. */
    weekday: number;
}

export const WAVE_BACKUP_DEFAULTS: IWaveBackupSettings = {
    enabled: false,
    frequency: 'day',
    everyHours: 6,
    time: '03:00',
    weekday: 7,
    keep: 7,
    timezone: 'UTC',
    toTelegram: false,
    chat: null,
    password: null,
};

export function normalizeBackupSettings(raw: unknown): IWaveBackupSettings {
    const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<IWaveBackupSettings>;
    const time =
        typeof value.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)
            ? value.time
            : '03:00';
    const zone =
        typeof value.timezone === 'string' && isValidZone(value.timezone) ? value.timezone : 'UTC';
    return {
        enabled: value.enabled === true,
        frequency:
            value.frequency === 'hours' || value.frequency === 'week' ? value.frequency : 'day',
        everyHours: clampInt(value.everyHours, 1, 23, 6),
        time,
        weekday: clampInt(value.weekday, 1, 7, 7),
        keep: clampInt(value.keep, 1, 500, 7),
        timezone: zone,
        toTelegram: value.toTelegram === true,
        chat: typeof value.chat === 'string' && value.chat.trim() ? value.chat.trim() : null,
        password:
            value.password &&
            typeof value.password === 'object' &&
            typeof value.password.enc === 'string'
                ? { enc: value.password.enc }
                : null,
    };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function isValidZone(zone: string): boolean {
    try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

/** Моменты по расписанию в окрестности now: последний наступивший и следующий. */
export function scheduleSlots(
    settings: IWaveBackupSettings,
    now: Date,
): { next: Date; previous: Date } {
    const local = dayjs(now).tz(settings.timezone);
    const [hour, minute] = settings.time.split(':').map(Number);

    if (settings.frequency === 'hours') {
        const step = settings.everyHours;
        const slotsOf = (day: Dayjs) => {
            const start = day.startOf('day');
            const list: Dayjs[] = [];
            for (let h = 0; h < 24; h += step) list.push(start.add(h, 'hour'));
            return list;
        };
        const today = slotsOf(local);
        const previous = [...today].reverse().find((slot) => !slot.isAfter(local)) ?? today[0];
        const next = today.find((slot) => slot.isAfter(local)) ?? slotsOf(local.add(1, 'day'))[0];
        return { previous: previous.toDate(), next: next.toDate() };
    }

    if (settings.frequency === 'day') {
        const today = local.hour(hour).minute(minute).second(0).millisecond(0);
        return today.isAfter(local)
            ? { previous: today.subtract(1, 'day').toDate(), next: today.toDate() }
            : { previous: today.toDate(), next: today.add(1, 'day').toDate() };
    }

    // Неделя: dayjs.day() — 0 воскресенье … 6 суббота; у нас 1 понедельник … 7 воскресенье.
    const target = settings.weekday % 7;
    const thisWeek = local.day(target).hour(hour).minute(minute).second(0).millisecond(0);
    const slot = thisWeek.isAfter(local) ? thisWeek.subtract(7, 'day') : thisWeek;
    return { previous: slot.toDate(), next: slot.add(7, 'day').toDate() };
}
