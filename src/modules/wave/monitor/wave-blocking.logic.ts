import type { IWaveNodeCheck } from '../nodes/wave-node-checks.service';
import type { IWaveCheckBrief } from './wave-monitor.messages';
import type {
    IWaveTimelineStep,
    TWaveIncidentSeverity,
    TWaveReachKind,
} from './wave-monitor.types';

/**
 * Wave: правила проверок доступности снаружи — без базы и сети, чтобы проверять их отдельно:
 * что считать блокировкой, какое событие открыть или закрыть, когда переключать на резервный IP само.
 */

/** Заблокирован ли адрес из России по итогу проверки: полностью или подтверждённо частично. */
export const blockedFromRussia = (check: Pick<IWaveNodeCheck, 'confirmed' | 'verdict'>) =>
    check.verdict === 'russia_unreachable' ||
    (check.verdict === 'russia_partial' && check.confirmed);

export const briefOf = (check: IWaveNodeCheck): IWaveCheckBrief => ({
    at: check.at,
    verdict: check.verdict,
    confirmed: check.confirmed,
    ports: check.ports.map((report) => ({
        port: report.port,
        verdict: report.verdict,
        ruOk: report.ruOk,
        ruTotal: report.ruTotal,
        foreignOk: report.foreignOk,
        foreignTotal: report.foreignTotal,
        link: report.link,
        error: report.error,
    })),
});

/** Цифры проверки для шага хронологии (значения шага — только строки и числа). */
export const stepData = (brief: IWaveCheckBrief): NonNullable<IWaveTimelineStep['data']> => {
    const main = brief.ports[0];
    return {
        verdict: brief.verdict,
        confirmed: brief.confirmed ? 1 : 0,
        port: main?.port ?? null,
        ruOk: main?.ruOk ?? null,
        ruTotal: main?.ruTotal ?? null,
        foreignOk: main?.foreignOk ?? null,
        foreignTotal: main?.foreignTotal ?? null,
        link: main?.link ?? null,
    };
};

/** Решение по итогу проверки — без базы, чтобы проверять правила отдельно. */
export function reachDecision(input: {
    check: Pick<IWaveNodeCheck, 'confirmed' | 'error' | 'verdict'>;
    /** Онлайн до падения (из события) и обычный для этого часа. */
    baseline: null | number;
    hasDown: boolean;
    online: null | number;
    open: null | TWaveReachKind;
    /** Серьёзность открытого события; null — неизвестна. */
    openSeverity: null | TWaveIncidentSeverity;
    usual: null | number;
}):
    | { type: 'close' }
    | { type: 'none' }
    | { type: 'open'; kind: TWaveReachKind; severity: TWaveIncidentSeverity }
    | {
          type: 'update';
          changed: boolean;
          kind: TWaveReachKind;
          severity: TWaveIncidentSeverity;
      }
    | { type: 'wait_online'; need: number } {
    const { check } = input;
    if (check.error || check.verdict === 'unknown') return { type: 'none' };
    const blocked = blockedFromRussia(check);
    const dead = check.verdict === 'port_unreachable';
    if (blocked || dead) {
        // Нода и так не на связи с панелью — её событие главнее, второе не заводим.
        if (input.hasDown && !input.open) return { type: 'none' };
        const kind: TWaveReachKind = blocked ? 'node_blocked' : 'server_down';
        const severity: TWaveIncidentSeverity =
            check.verdict === 'russia_partial' ? 'warn' : 'crit';
        if (input.open) {
            // Вид сменился (блокировка ↔ порт не отвечает) — событие меняет вид. Тот же вид — серьёзность только
            // растёт: частичная ↔ полная может мигать, и понижать на каждом мигании — лишний шум.
            const was = input.openSeverity ?? severity;
            const next =
                input.open !== kind
                    ? severity
                    : was === 'crit' || severity === 'crit'
                      ? 'crit'
                      : 'warn';
            return {
                type: 'update',
                kind,
                severity: next,
                changed: input.open !== kind || next !== was,
            };
        }
        return { type: 'open', kind, severity };
    }
    if (!input.open || check.verdict !== 'reachable') return { type: 'none' };
    // Порт снова открыт — закрываем, когда вернулся и онлайн (если было падение): половина от меньшего из
    // «до падения» и «обычно в этот час».
    if (input.baseline && input.baseline > 0) {
        const need = 0.5 * Math.min(input.baseline, input.usual ?? input.baseline);
        if (input.online !== null && input.online < need)
            return { type: 'wait_online', need: Math.round(need) };
    }
    return { type: 'close' };
}

const DAY_MS = 86_400_000;
/** Решаем только по свежей проверке рабочего адреса. */
const AUTO_FRESH_MS = 30 * 60_000;
/** Попытка сорвалась из-за Check-Host (не ответил) — повторяем так скоро, а не через сутки. */
export const AUTO_RETRY_MS = 10 * 60_000;

/**
 * «Переключать само»: рабочий адрес по свежей проверке (до 30 минут) не открывается из России, а из других стран
 * открывается; не чаще раза в сутки на ноду — и неудачная попытка тоже ждёт сутки. Если же попытку сорвал сам
 * Check-Host (резервные не проверились), повторяем через 10 минут.
 */
export function autoEligible(input: {
    address: string;
    autoTriedAt: null | string;
    disabled: boolean;
    isIp: boolean;
    lastSwitchAt: null | string;
    latest: { at: string; verdict: string } | null;
    maintenance: boolean;
    now: number;
    /** Прошлую попытку сорвал Check-Host. */
    retrySoon: boolean;
}): boolean {
    const { now } = input;
    if (input.disabled || input.maintenance || !input.isIp) return false;
    if (input.lastSwitchAt && now - Date.parse(input.lastSwitchAt) < DAY_MS) return false;
    const wait = input.retrySoon ? AUTO_RETRY_MS : DAY_MS;
    if (input.autoTriedAt && now - Date.parse(input.autoTriedAt) < wait) return false;
    const latest = input.latest;
    return (
        !!latest &&
        latest.verdict === 'russia_unreachable' &&
        now - Date.parse(latest.at) <= AUTO_FRESH_MS
    );
}
