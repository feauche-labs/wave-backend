import type { TWaveIncidentKind } from '../monitor/wave-monitor.types';

/**
 * Wave: сценарии — что панель делает сама, когда с нодой беда. Таблица «событие × шаг» для всех нод и свои правила
 * отдельных нод (строка «как у всех» или своя, своё имя хоста). Хранится в wave_settings, читается на каждом шаге
 * планировщика — меняется без перезапуска панели.
 */

export const WAVE_SCENARIO_TRIGGERS = [
    'node_down',
    'node_blocked',
    'server_down',
    'online_drop',
    'overload',
] as const;
export type TWaveScenarioTrigger = (typeof WAVE_SCENARIO_TRIGGERS)[number];

/**
 * Действия — в порядке выполнения: проверка по ключу первой (ключ берётся из подписки — отключённых хостов в ней
 * уже нет), потом резервный IP, потом хосты.
 */
export const WAVE_SCENARIO_STEPS = ['dpi', 'reserve', 'disable', 'rename'] as const;
export type TWaveScenarioStep = (typeof WAVE_SCENARIO_STEPS)[number];

/** Имя хоста: пометка в начало (после флага страны), в конец или новое имя целиком. */
export type TWaveRenameMode = 'append' | 'prepend' | 'replace';

export interface IWaveScenarioRow {
    /** Защита Check-Host (только «Нода не на связи»): порт из России открывается — хосты не трогать. */
    guard: boolean;
    /** Ждать столько минут после открытия события. */
    hold: number;
    steps: Record<TWaveScenarioStep, boolean>;
}

export interface IWaveScenarioName {
    /** Новое имя целиком — оставить флаг страны в начале. */
    keepFlag: boolean;
    mode: TWaveRenameMode;
    text: string;
}

export interface IWaveScenarioSettings {
    /** Отключать хосты не больше чем у 2 нод разом. */
    brake: boolean;
    dpi: {
        /** Не дороже стольких долларов в сутки на все проверки сценариев. */
        dailyUsd: number;
        /** Не чаще раза в столько часов на ноду. */
        everyHours: number;
        /** Дождаться итога: VPN работает — остальные шаги не делать. */
        gate: boolean;
    };
    name: IWaveScenarioName;
    reserve: {
        /** Менять DNS-записи и мосты BS Checker вместе с адресом. */
        dns: boolean;
        /** Не чаще раза в столько часов на ноду (по любому переключению). */
        everyHours: number;
    };
    /** Когда событие закончится — вернуть как было (хосты и имена; резервный IP остаётся). */
    restore: boolean;
    rows: Record<TWaveScenarioTrigger, IWaveScenarioRow>;
    /** Не трогать хосты, если нода в волне (разом упали ноды одного провайдера или страны). */
    skipWave: boolean;
}

/** Свои правила ноды: только строки, которые отличаются от общих, и своё имя хоста. */
export interface IWaveScenarioNodeRules {
    name: IWaveScenarioName | null;
    rows: Partial<Record<TWaveScenarioTrigger, IWaveScenarioRow>>;
}

export const WAVE_SCENARIO_SETTINGS_KEY = 'scenarios.settings';
export const WAVE_SCENARIO_NODE_PREFIX = 'scenarios.node:';

/** «Ждать»: сразу, 1, 2, 5, 10, 15 минут. */
export const WAVE_SCENARIO_HOLDS = [0, 1, 2, 5, 10, 15] as const;
/** Длина имени хоста у Ремны. */
export const HOST_REMARK_MAX = 100;
const NAME_TEXT_MAX = 60;

const row = (hold: number, guard = false): IWaveScenarioRow => ({
    hold,
    guard,
    steps: { dpi: false, reserve: false, disable: false, rename: false },
});

/** По умолчанию ничего не делаем: после обновления рабочая панель не начнёт менять хосты сама. */
export const WAVE_SCENARIO_DEFAULTS: IWaveScenarioSettings = {
    rows: {
        node_down: row(2, true),
        node_blocked: row(0),
        server_down: row(2),
        online_drop: row(1),
        overload: row(10),
    },
    restore: true,
    skipWave: true,
    brake: true,
    dpi: { everyHours: 2, dailyUsd: 1, gate: true },
    reserve: { everyHours: 24, dns: true },
    name: { mode: 'prepend', text: '⚠️', keepFlag: true },
};

/** Строка таблицы для вида события; волна и прочее — не триггер. */
export function triggerOf(kind: string): null | TWaveScenarioTrigger {
    if (kind === 'cpu_high' || kind === 'mem_high' || kind === 'channel_high') return 'overload';
    return (WAVE_SCENARIO_TRIGGERS as readonly string[]).includes(kind)
        ? (kind as TWaveScenarioTrigger)
        : null;
}

export const isTrigger = (value: unknown): value is TWaveScenarioTrigger =>
    typeof value === 'string' && (WAVE_SCENARIO_TRIGGERS as readonly string[]).includes(value);

export type TWaveScenarioKind = Exclude<TWaveIncidentKind, 'wave'>;

const asObject = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

const clamp = (value: unknown, min: number, max: number, fallback: number, digits = 0) => {
    const number = typeof value === 'number' ? value : Number(value);
    if (value === null || value === undefined || value === '' || !Number.isFinite(number))
        return fallback;
    const k = 10 ** digits;
    return Math.round(Math.min(max, Math.max(min, number)) * k) / k;
};

const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);

export function normalizeRow(
    raw: unknown,
    trigger: TWaveScenarioTrigger,
    fallback: IWaveScenarioRow,
): IWaveScenarioRow {
    const input = asObject(raw);
    const steps = asObject(input.steps);
    const hold = clamp(input.hold, 0, 60, fallback.hold);
    return {
        hold,
        // Защита есть только у «Нода не на связи»: у остальных Check-Host уже был — по нему событие и открылось.
        guard: trigger === 'node_down' ? bool(input.guard, fallback.guard) : false,
        steps: {
            dpi: bool(steps.dpi, fallback.steps.dpi),
            reserve: bool(steps.reserve, fallback.steps.reserve),
            disable: bool(steps.disable, fallback.steps.disable),
            rename: bool(steps.rename, fallback.steps.rename),
        },
    };
}

export function normalizeName(raw: unknown, fallback: IWaveScenarioName): IWaveScenarioName {
    const input = asObject(raw);
    const mode = ['append', 'prepend', 'replace'].includes(String(input.mode))
        ? (input.mode as TWaveRenameMode)
        : fallback.mode;
    const text =
        typeof input.text === 'string'
            ? Array.from(input.text.replace(/\s+/g, ' ').trim()).slice(0, NAME_TEXT_MAX).join('')
            : fallback.text;
    return { mode, text, keepFlag: bool(input.keepFlag, fallback.keepFlag) };
}

export function normalizeSettings(raw: unknown): IWaveScenarioSettings {
    const input = asObject(raw);
    const rows = asObject(input.rows);
    const dpi = asObject(input.dpi);
    const reserve = asObject(input.reserve);
    const d = WAVE_SCENARIO_DEFAULTS;
    return {
        rows: Object.fromEntries(
            WAVE_SCENARIO_TRIGGERS.map((trigger) => [
                trigger,
                normalizeRow(rows[trigger], trigger, d.rows[trigger]),
            ]),
        ) as IWaveScenarioSettings['rows'],
        restore: bool(input.restore, d.restore),
        skipWave: bool(input.skipWave, d.skipWave),
        brake: bool(input.brake, d.brake),
        dpi: {
            everyHours: clamp(dpi.everyHours, 1, 24, d.dpi.everyHours),
            dailyUsd: clamp(dpi.dailyUsd, 0.05, 100, d.dpi.dailyUsd, 2),
            gate: bool(dpi.gate, d.dpi.gate),
        },
        reserve: {
            everyHours: clamp(reserve.everyHours, 1, 168, d.reserve.everyHours),
            dns: bool(reserve.dns, d.reserve.dns),
        },
        name: normalizeName(input.name, d.name),
    };
}

/** Свои правила ноды: строка — целиком своя (недостающее берётся из общей), имя — своё или null. */
export function normalizeNodeRules(
    raw: unknown,
    base: IWaveScenarioSettings,
): IWaveScenarioNodeRules {
    const input = asObject(raw);
    const rows = asObject(input.rows);
    const result: IWaveScenarioNodeRules = { rows: {}, name: null };
    for (const trigger of WAVE_SCENARIO_TRIGGERS) {
        if (rows[trigger] && typeof rows[trigger] === 'object')
            result.rows[trigger] = normalizeRow(rows[trigger], trigger, base.rows[trigger]);
    }
    if (input.name && typeof input.name === 'object')
        result.name = normalizeName(input.name, base.name);
    return result;
}

export const emptyRules = (rules: IWaveScenarioNodeRules) =>
    !rules.name && Object.keys(rules.rows).length === 0;

// ── Попытки ───────────────────────────────────────────────────────────────────────────

export type TWaveRunStatus = 'cancelled' | 'done' | 'running' | 'waiting';
export type TWaveRunStage = 'done' | 'dpi' | 'dpi_wait' | 'guard' | 'hosts' | 'reserve';
export type TWaveRunOutcome = 'failed' | 'ok' | 'partial' | 'skipped';
export type TWaveRunRestore = 'held' | 'kept' | 'none' | 'restored';
export type TWaveRunTone = 'bad' | 'info' | 'ok' | 'wait' | 'warn';
/** Итог шага для итога попытки: сделано, не вышло, вышло частично, остановлено проверкой (ложная тревога). */
export type TWaveRunResult = 'fail' | 'ok' | 'partial' | 'stop';

/** Шаг попытки. Текст собирают интерфейс и Telegram — по коду и цифрам. */
export interface IWaveRunStep {
    at: string;
    code: string;
    /** Цифры и подписи шага; списки — строкой через запятую (шаг уходит и в «Что происходило»). */
    data?: Record<string, null | number | string>;
    /** Для итога попытки; нет — строка-пояснение. */
    result?: TWaveRunResult;
    step: 'check' | 'restore' | TWaveScenarioStep;
    tone: TWaveRunTone;
}

/** Правило на момент срабатывания. */
export interface IWaveRunRule extends IWaveScenarioRow {
    /** Своё имя хоста у ноды (иначе общее). */
    name: IWaveScenarioName;
    /** Строка из своих правил ноды. */
    own: boolean;
}
