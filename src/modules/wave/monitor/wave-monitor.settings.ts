/**
 * Wave: пороги мониторинга нод. Хранятся в wave_settings («monitoring.settings») и читаются на каждом шаге
 * монитора — меняются со страницы настроек без перезапуска панели.
 */
export interface IWaveMonitorSettings {
    /** Следить за нодами и заводить события. */
    enabled: boolean;

    /** Нода не на связи: столько проверок подряд (раз в 10 с) без ответа — событие. */
    downConfirmChecks: number;
    /** …и столько проверок подряд на связи — событие закрывается. */
    downRecoveryChecks: number;

    cpuEnabled: boolean;
    /** Нагрузка на ядро (load average / число ядер). */
    cpuLoadPerCore: number;
    memEnabled: boolean;
    memPercent: number;
    /** Канал — только у нод, где указан лимит канала (карточка ноды). */
    channelEnabled: boolean;
    channelPercent: number;
    /** Нагрузка, память, канал: превышение должно держаться столько минут (и столько же — возврат в норму). */
    resourceMinutes: number;

    onlineEnabled: boolean;
    /** Онлайн упал на столько процентов от обычного за последний час… */
    onlineDropPercent: number;
    /** …если обычно на ноде хотя бы столько человек. */
    onlineMin: number;
    onlineConfirmChecks: number;
    /** Закрывается, когда онлайн вернулся к этой доле от обычного. */
    onlineRecoveryPercent: number;

    /** Волна: столько нод одного провайдера (или страны) не на связи… */
    waveEnabled: boolean;
    waveMinNodes: number;
    /** …за столько минут. */
    waveWindowMinutes: number;

    /** Доступность из России (Check-Host): проверять каждый адрес по расписанию. */
    blockingEnabled: boolean;
    /** …раз в столько часов (пока по ноде открыто событие о доступности — раз в 5 минут). */
    blockingPeriodHours: number;
    /** Порт проверки; 0 — порт, к которому подключаются люди (из подключений ноды, обычно 443). */
    blockingPort: number;
    /** Онлайн упал — сразу проверить снаружи: блокировка, сервер или ни то ни другое. */
    blockingOnDrop: boolean;
    /** Из России открывается не везде — повторить через минуту, прежде чем делать вывод. */
    blockingConfirmPartial: boolean;
    /** Нода не на связи с панелью — проверить её порт снаружи (сервер выключен или только связь с панелью). */
    blockingOnDown: boolean;

    /** Напоминать о незакрытом сбое раз в столько часов (0 — не напоминать). */
    reminderHours: number;
    /** Предупреждения (нагрузка, память, канал, онлайн) — без звука. */
    warnSilent: boolean;
    /** Тот же сбой той же ноды повторился в течение стольких минут — тихим ответом на прошлое сообщение. */
    repeatQuietMinutes: number;
    /** Часовой пояс для времени в сообщениях («открыто в 17:13»); сервер панели обычно живёт в UTC. */
    timeZone: string;
}

export const WAVE_MONITOR_SETTINGS_KEY = 'monitoring.settings';

export const WAVE_MONITOR_DEFAULTS: IWaveMonitorSettings = {
    enabled: true,
    downConfirmChecks: 4,
    downRecoveryChecks: 3,
    cpuEnabled: true,
    cpuLoadPerCore: 1.5,
    memEnabled: true,
    memPercent: 90,
    channelEnabled: true,
    channelPercent: 90,
    resourceMinutes: 2,
    onlineEnabled: true,
    onlineDropPercent: 80,
    onlineMin: 30,
    onlineConfirmChecks: 4,
    onlineRecoveryPercent: 50,
    waveEnabled: true,
    waveMinNodes: 2,
    waveWindowMinutes: 10,
    blockingEnabled: true,
    blockingPeriodHours: 24,
    blockingPort: 0,
    blockingOnDrop: true,
    blockingConfirmPartial: true,
    blockingOnDown: true,
    reminderHours: 8,
    warnSilent: true,
    repeatQuietMinutes: 10,
    timeZone: 'UTC',
};

/** Числа: [наименьшее, наибольшее]. Всё, что вне границ, прижимаем к ним; не число — значение по умолчанию. */
const LIMITS: { [K in keyof IWaveMonitorSettings]?: [number, number] } = {
    downConfirmChecks: [1, 60],
    downRecoveryChecks: [1, 60],
    cpuLoadPerCore: [0.2, 20],
    memPercent: [50, 100],
    channelPercent: [10, 100],
    resourceMinutes: [1, 60],
    onlineDropPercent: [10, 100],
    onlineMin: [1, 100_000],
    onlineConfirmChecks: [1, 60],
    onlineRecoveryPercent: [5, 100],
    waveMinNodes: [2, 100],
    waveWindowMinutes: [1, 120],
    blockingPeriodHours: [1, 168],
    blockingPort: [0, 65535],
    reminderHours: [0, 72],
    repeatQuietMinutes: [0, 240],
};

function isTimeZone(value: unknown): value is string {
    if (typeof value !== 'string' || !value || value.length > 64) return false;
    try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

export function normalizeMonitorSettings(raw: unknown): IWaveMonitorSettings {
    const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const result = { ...WAVE_MONITOR_DEFAULTS };
    for (const key of Object.keys(WAVE_MONITOR_DEFAULTS) as (keyof IWaveMonitorSettings)[]) {
        const fallback = WAVE_MONITOR_DEFAULTS[key];
        const value = input[key];
        if (key === 'timeZone') {
            result.timeZone = isTimeZone(value) ? value : WAVE_MONITOR_DEFAULTS.timeZone;
            continue;
        }
        if (typeof fallback === 'boolean') {
            (result[key] as boolean) = typeof value === 'boolean' ? value : fallback;
            continue;
        }
        const limits = LIMITS[key];
        const number = typeof value === 'number' ? value : Number(value);
        if (!Number.isFinite(number) || !limits) {
            (result[key] as number) = fallback as number;
            continue;
        }
        const clamped = Math.min(limits[1], Math.max(limits[0], number));
        // Доли (нагрузка на ядро) — с одним знаком после запятой, остальное — целые.
        (result[key] as number) =
            key === 'cpuLoadPerCore' ? Math.round(clamped * 10) / 10 : Math.round(clamped);
    }
    return result;
}
