import { isIP } from 'node:net';

import { BadRequestException } from '@nestjs/common';

import { tl } from '../wave-language';

/**
 * Wave: настройки Limiter — встроенного ограничителя устройств (syvlech/remnawave-limiter, перенесён из
 * RemnaDrop). Те же правила, что у движка: сколько адресов считать одним устройством, сколько раз превышение
 * должно повториться, что делать дальше. Изменяемые на ходу значения движок держит в своём хранилище
 * (config:overrides) — их меняют и панель, и кнопки в Telegram; здесь — копия для панели и проверка значений.
 */
export type TWaveLimiterMode = 'auto' | 'manual';

/** Версия движка в образе (integrations/limiter-runtime/UPSTREAM) — менять вместе с ним. */
export const LIMITER_ENGINE_VERSION = '5.3.1';

export interface IWaveLimiterSettings {
    /** Ручной режим — только сообщить; автоматический — отключать подписку по правилам. */
    mode: TWaveLimiterMode;
    activeWindowSeconds: number;
    asnGrouping: boolean;
    autoRestoreMinutes: number;
    checkIntervalSeconds: number;
    cooldownSeconds: number;
    dailyReport: boolean;
    defaultDeviceLimit: number;
    enabled: boolean;
    ignoreDurationMinutes: number;
    ignoredIps: string[];
    ignoredNodes: string[];
    /** Номера пользователей Remnawave, которых проверка пропускает всегда. */
    ignoredUsers: string[];
    logLevel: string;
    sharedHwidHistoryDays: number;
    sharedHwidMonitor: boolean;
    softWarnings: boolean;
    subnetGrouping: boolean;
    subnetPrefixV4: number;
    telegramNotifications: boolean;
    thresholdWindowSeconds: number;
    tolerance: number;
    toleranceMultiplier: number;
    trafficHeavyDays: number;
    trafficHeavyGb: number;
    trafficIgnoredNodes: string[];
    trafficMonitor: boolean;
    trafficSpikeFactor: number;
    trafficSpikeMinGb: number;
    userCacheTtlSeconds: number;
    violationThreshold: number;
}

/**
 * По умолчанию проверка выключена: включает владелец, прочитав настройки. Режим — ручной (только сообщать).
 */
export const WAVE_LIMITER_DEFAULTS: IWaveLimiterSettings = {
    enabled: false,
    mode: 'manual',
    checkIntervalSeconds: 60,
    activeWindowSeconds: 120,
    tolerance: 1,
    toleranceMultiplier: 0,
    defaultDeviceLimit: 0,
    violationThreshold: 3,
    thresholdWindowSeconds: 3600,
    cooldownSeconds: 300,
    autoRestoreMinutes: 15,
    softWarnings: false,
    subnetGrouping: false,
    subnetPrefixV4: 24,
    asnGrouping: false,
    trafficMonitor: false,
    trafficSpikeFactor: 10,
    trafficSpikeMinGb: 150,
    trafficHeavyGb: 200,
    trafficHeavyDays: 5,
    sharedHwidMonitor: false,
    sharedHwidHistoryDays: 30,
    dailyReport: false,
    ignoredNodes: [],
    ignoredUsers: [],
    ignoredIps: [],
    trafficIgnoredNodes: [],
    ignoreDurationMinutes: 360,
    userCacheTtlSeconds: 600,
    logLevel: 'info',
    telegramNotifications: true,
};

const BOOLEAN_KEYS = [
    'enabled',
    'softWarnings',
    'subnetGrouping',
    'asnGrouping',
    'trafficMonitor',
    'sharedHwidMonitor',
    'dailyReport',
    'telegramNotifications',
] as const;

/**
 * Допустимые значения чисел — те же, что принимает сам движок (иначе значение, заданное кнопками в Telegram,
 * панель не смогла бы прочитать). Дробными могут быть только два множителя.
 */
const RANGES: Partial<Record<keyof IWaveLimiterSettings, [number, number]>> = {
    checkIntervalSeconds: [1, 31_536_000],
    activeWindowSeconds: [1, 31_536_000],
    tolerance: [0, 2_147_483_647],
    toleranceMultiplier: [0, 100],
    defaultDeviceLimit: [0, 2_147_483_647],
    violationThreshold: [1, 2_147_483_647],
    thresholdWindowSeconds: [1, 31_536_000],
    cooldownSeconds: [1, 31_536_000],
    autoRestoreMinutes: [0, 525_600],
    ignoreDurationMinutes: [0, 525_600],
    userCacheTtlSeconds: [1, 31_536_000],
    subnetPrefixV4: [8, 32],
    trafficSpikeFactor: [1.5, 100],
    trafficSpikeMinGb: [1, 1_000_000],
    trafficHeavyGb: [0, 1_000_000],
    trafficHeavyDays: [1, 7],
    sharedHwidHistoryDays: [0, 365],
};

const FRACTIONAL = new Set<keyof IWaveLimiterSettings>([
    'trafficSpikeFactor',
    'toleranceMultiplier',
]);

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const USER_ID = /^[1-9][0-9]{0,15}$/;

export function isValidIpOrCidr(value: string): boolean {
    const [address, prefix, ...rest] = value.split('/');
    const family = isIP(address);
    if (rest.length > 0 || family === 0) return false;
    if (prefix === undefined) return true;
    const bits = Number(prefix);
    return /^\d{1,3}$/.test(prefix) && bits >= 0 && bits <= (family === 4 ? 32 : 128);
}

const invalid = (en: string, ru: string): BadRequestException =>
    new BadRequestException(tl(en, ru));

/** Проверить и дополнить настройки значениями по умолчанию. Лишние поля отбрасываются. */
export function normalizeLimiterSettings(input: unknown): IWaveLimiterSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw invalid('Invalid Limiter settings.', 'Некорректные настройки Limiter.');
    const source = input as Record<string, unknown>;
    const value = { ...WAVE_LIMITER_DEFAULTS } as unknown as Record<string, unknown>;
    for (const key of Object.keys(WAVE_LIMITER_DEFAULTS)) {
        if (source[key] !== undefined) value[key] = source[key];
    }
    const settings = value as unknown as IWaveLimiterSettings;

    if (!['manual', 'auto'].includes(settings.mode))
        throw invalid('Unknown Limiter mode.', 'Неизвестный режим Limiter.');
    for (const key of BOOLEAN_KEYS) {
        if (typeof settings[key] !== 'boolean')
            throw invalid(`Invalid switch: ${key}.`, `Некорректный переключатель: ${key}.`);
    }
    for (const [key, [min, max]] of Object.entries(RANGES) as [
        keyof IWaveLimiterSettings,
        [number, number],
    ][]) {
        const number = settings[key];
        if (
            typeof number !== 'number' ||
            !Number.isFinite(number) ||
            number < min ||
            number > max ||
            (!FRACTIONAL.has(key) && !Number.isInteger(number))
        )
            throw invalid(
                `The value of ${key} must be from ${min} to ${max}.`,
                `Значение ${key} должно быть от ${min} до ${max}.`,
            );
    }
    if (
        settings.thresholdWindowSeconds <=
        (settings.violationThreshold - 1) *
            (settings.cooldownSeconds + settings.checkIntervalSeconds)
    )
        throw invalid(
            'The counting window is too short for this number of repeats, pause and check interval.',
            'Окно подсчёта слишком короткое для выбранного числа повторений, паузы и интервала проверки.',
        );
    if (!['trace', 'debug', 'info', 'warn', 'error'].includes(settings.logLevel))
        throw invalid('Unknown log level.', 'Неизвестный уровень журнала.');
    for (const key of [
        'ignoredNodes',
        'ignoredUsers',
        'ignoredIps',
        'trafficIgnoredNodes',
    ] as const) {
        const list = settings[key];
        if (
            !Array.isArray(list) ||
            list.length > 500 ||
            list.some((item) => typeof item !== 'string')
        )
            throw invalid(`Invalid list: ${key}.`, `Некорректный список: ${key}.`);
        settings[key] = [...new Set(list.map((item) => item.trim()).filter(Boolean))];
    }
    if ([...settings.ignoredNodes, ...settings.trafficIgnoredNodes].some((id) => !UUID.test(id)))
        throw invalid('Unknown node in the list.', 'В списке есть неизвестная нода.');
    if (settings.ignoredUsers.some((id) => !USER_ID.test(id)))
        throw invalid(
            'Invalid user number in the list.',
            'В списке есть некорректный номер пользователя.',
        );
    const badIp = settings.ignoredIps.find((ip) => !isValidIpOrCidr(ip));
    if (badIp)
        throw invalid(
            `Not an IP address or subnet: ${badIp}.`,
            `Это не IP-адрес и не подсеть: ${badIp}.`,
        );
    return settings;
}

/** Настройки, которые движок меняет на ходу (и из Telegram): имя переменной движка → поле панели. */
export const LIMITER_EDITABLE: Record<string, keyof IWaveLimiterSettings> = {
    ACTION_MODE: 'mode',
    CHECK_INTERVAL: 'checkIntervalSeconds',
    ACTIVE_IP_WINDOW: 'activeWindowSeconds',
    COOLDOWN: 'cooldownSeconds',
    TOLERANCE: 'tolerance',
    TOLERANCE_MULTIPLIER: 'toleranceMultiplier',
    DEFAULT_DEVICE_LIMIT: 'defaultDeviceLimit',
    USER_CACHE_TTL: 'userCacheTtlSeconds',
    VIOLATION_THRESHOLD: 'violationThreshold',
    VIOLATION_THRESHOLD_WINDOW: 'thresholdWindowSeconds',
    AUTO_DISABLE_DURATION: 'autoRestoreMinutes',
    IGNORE_DURATION: 'ignoreDurationMinutes',
    AUTO_NOTIFY_SOFT: 'softWarnings',
    SUBNET_GROUPING: 'subnetGrouping',
    SUBNET_PREFIX_V4: 'subnetPrefixV4',
    ASN_GROUPING: 'asnGrouping',
    DAILY_REPORT: 'dailyReport',
    TRAFFIC_MONITOR: 'trafficMonitor',
    TRAFFIC_SPIKE_FACTOR: 'trafficSpikeFactor',
    TRAFFIC_SPIKE_MIN_GB: 'trafficSpikeMinGb',
    TRAFFIC_HEAVY_GB: 'trafficHeavyGb',
    TRAFFIC_HEAVY_DAYS: 'trafficHeavyDays',
    SHARED_HWID_MONITOR: 'sharedHwidMonitor',
    SHARED_HWID_HISTORY_DAYS: 'sharedHwidHistoryDays',
    LOG_LEVEL: 'logLevel',
};

export function limiterOverrides(settings: IWaveLimiterSettings): Record<string, string> {
    return Object.fromEntries(
        Object.entries(LIMITER_EDITABLE).map(([env, key]) => [env, String(settings[key])]),
    );
}

/** Наложить значения движка (строки) на настройки панели. */
export function applyLimiterOverrides(
    base: IWaveLimiterSettings,
    values: Record<string, string>,
): IWaveLimiterSettings {
    const merged: Record<string, unknown> = { ...base };
    for (const [env, key] of Object.entries(LIMITER_EDITABLE)) {
        const raw = values[env];
        if (raw === undefined) continue;
        const sample = WAVE_LIMITER_DEFAULTS[key];
        merged[key] =
            typeof sample === 'boolean'
                ? raw === 'true'
                : typeof sample === 'number'
                  ? Number(raw)
                  : raw;
    }
    return normalizeLimiterSettings(merged);
}

/** Только изменяемые на ходу поля — их копию панель обновляет после изменений из Telegram. */
export function editableSubset(settings: IWaveLimiterSettings): Partial<IWaveLimiterSettings> {
    return Object.fromEntries(Object.values(LIMITER_EDITABLE).map((key) => [key, settings[key]]));
}

/** Ссылка на подписку пользователя — для сообщений и карточки события. */
export function limiterSubscriptionUrl(shortUuid: null | string | undefined): null | string {
    const domain = process.env.SUB_PUBLIC_DOMAIN;
    if (!domain || !shortUuid) return null;
    try {
        const url = new URL(domain.includes('://') ? domain : `https://${domain}`);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
            return null;
        url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(shortUuid)}`;
        url.search = '';
        url.hash = '';
        return url.toString();
    } catch {
        return null;
    }
}

export const LIMITER_ACTIONS = [
    'drop',
    'disable',
    'disable_temp',
    'enable',
    'ignore',
    'ignore_temp',
    'unignore',
] as const;

export type TLimiterAction = (typeof LIMITER_ACTIONS)[number];

export const LIMITER_EVENT_TYPES = [
    'violation_detected',
    'soft_violation_detected',
    'traffic_spike',
    'traffic_heavy',
    'shared_hwid',
    'daily_report',
    'action',
    'settings_changed',
] as const;

export const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
