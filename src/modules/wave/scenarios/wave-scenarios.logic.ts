import type {
    IWaveRunRule,
    IWaveRunStep,
    IWaveScenarioName,
    IWaveScenarioNodeRules,
    IWaveScenarioRow,
    IWaveScenarioSettings,
    TWaveRunOutcome,
    TWaveScenarioTrigger,
} from './wave-scenarios.types';

import { dpiVerdict } from '../integrations/wave-dpi.logic';
import { HOST_REMARK_MAX } from './wave-scenarios.types';

/**
 * Wave: правила сценариев без базы и сети — новое имя хоста, строка для ноды, итог попытки, когда начинать, работает
 * ли VPN по ключу, держит ли защита Check-Host. Отдельно, чтобы проверять их без панели.
 */

const FLAG = /^(\p{Regional_Indicator}{2}|\p{Extended_Pictographic})\s*/u;

/** Длина в символах, а не в кодах UTF-16: флаг страны — один символ для глаза, но не для обрезки. */
const cut = (text: string, max: number) => Array.from(text).slice(0, max).join('');

/**
 * Новое имя хоста: текст в начало (после флага страны), в конец или вместо всего имени — тогда флаг остаётся, если
 * не выключить. Пометка уже стоит — имя то же (второй раз не добавляем). Длиннее 100 символов Ремна не примет.
 */
export function renamed(name: string, rename: IWaveScenarioName): string {
    const mark = rename.text.trim();
    if (!mark) return name;
    const flag = FLAG.exec(name);
    let next: string;
    if (rename.mode === 'replace') {
        next = flag && rename.keepFlag && !FLAG.test(mark) ? `${flag[1]} ${mark}` : mark;
    } else if (rename.mode === 'append') {
        next = name.endsWith(mark) ? name : `${name} ${mark}`;
    } else {
        const rest = flag ? name.slice(flag[0].length) : name;
        next = rest.startsWith(mark)
            ? name
            : flag
              ? `${flag[1]} ${mark} ${rest}`
              : `${mark} ${rest}`;
    }
    return cut(next, HOST_REMARK_MAX);
}

/** Правило ноды для строки: своя строка или общая; имя — своё или общее. */
export function ruleFor(
    settings: IWaveScenarioSettings,
    rules: IWaveScenarioNodeRules | undefined,
    trigger: TWaveScenarioTrigger,
): IWaveRunRule {
    const own = rules?.rows[trigger];
    const row: IWaveScenarioRow = own ?? settings.rows[trigger];
    return {
        hold: row.hold,
        guard: row.guard,
        steps: { ...row.steps },
        own: !!own,
        name: rules?.name ?? settings.name,
    };
}

export const hasSteps = (row: Pick<IWaveScenarioRow, 'steps'>) =>
    Object.values(row.steps).some(Boolean);

/** Хоть что-то в хостах: только тогда нужна защита Check-Host. */
export const touchesHosts = (row: Pick<IWaveScenarioRow, 'steps'>) =>
    row.steps.disable || row.steps.rename;

/** Пауза между сбоями: после прошлого возврата на этой ноде по той же строке — не раньше чем через 10 минут. */
export const REPEAT_PAUSE_MS = 10 * 60_000;

/** Когда начинать: открытие события + «Ждать», но не раньше паузы после прошлого возврата. */
export function dueAt(base: number, holdMinutes: number, lastRestoredAt: null | number): number {
    const due = base + holdMinutes * 60_000;
    return lastRestoredAt === null ? due : Math.max(due, lastRestoredAt + REPEAT_PAUSE_MS);
}

/** Защита держит: из России порт открывается хотя бы частично — пользователи подключаются, хосты не трогаем. */
export const guardHolds = (verdict: string) =>
    verdict === 'reachable' || verdict === 'russia_partial';

/**
 * Итог проверки по ключу для «Дождаться итога»: works — открывается во всех точках (дальше не идём); blocked —
 * нигде; partial — в части; none — данных нет (не дождались, отменена, не удалась).
 */
export function dpiState(check: {
    status: string;
    success: null | number;
    total: number;
    unknown: number;
}): 'blocked' | 'none' | 'partial' | 'works' {
    const verdict = dpiVerdict(check);
    if (verdict.level === 'good') return 'works';
    if (verdict.level === 'bad') return 'blocked';
    if (verdict.level === 'warn' && check.status === 'completed') return 'partial';
    return 'none';
}

/**
 * Итог попытки: остановлено проверкой (защита, VPN работает) и больше ничего — «ложная тревога»; всё вышло —
 * «всё вышло»; что-то вышло, что-то нет — «частично»; ничего не вышло — «не вышло».
 */
export function outcomeOf(steps: Pick<IWaveRunStep, 'result'>[]): TWaveRunOutcome {
    const results = steps.map((step) => step.result).filter(Boolean);
    const partial = results.filter((result) => result === 'partial').length;
    const ok = results.filter((result) => result === 'ok').length + partial;
    const fail = results.filter((result) => result === 'fail').length + partial;
    const stop = results.filter((result) => result === 'stop').length;
    if (stop && !ok && !fail) return 'skipped';
    if (!fail) return ok ? 'ok' : 'skipped';
    return ok ? 'partial' : 'failed';
}
