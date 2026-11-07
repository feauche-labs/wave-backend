import type { IWaveNodeCheck } from '../nodes/wave-node-checks.service';
import type { IWaveCheckBrief } from './wave-monitor.messages';
import type {
    IWaveTimelineStep,
    TWaveIncidentSeverity,
    TWaveReachKind,
} from './wave-monitor.types';

/**
 * Wave: правила проверок доступности снаружи — без базы и сети, чтобы проверять их отдельно:
 * что считать блокировкой, какое событие открыть или закрыть.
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
