import type { IWaveNodeCheck } from './wave-node-checks.service';
import type { IWaveReserveCheck } from './wave-node-reserve.service';

import { isIP } from 'node:net';

/** Wave: правила резервных IP без базы — единое написание адреса, итог проверки, можно ли переключать. */

/** Переключать можно только на адрес, который отвечал при проверке не дольше суток назад. */
export const CHECK_FRESH_MS = 24 * 3_600_000;

export const normalizeIp = (ip: string) => {
    const value = ip.trim();
    // IPv6 — в одном написании, чтобы не было двух одинаковых адресов разного вида.
    if (isIP(value) === 6) {
        try {
            return new URL(`http://[${value}]/`).hostname.slice(1, -1);
        } catch {
            return value.toLowerCase();
        }
    }
    return value;
};

export const summaryOf = (check: IWaveNodeCheck): IWaveReserveCheck => {
    const main = check.ports[0];
    return {
        uuid: check.uuid,
        at: check.at,
        ok: check.verdict === 'reachable',
        verdict: check.verdict,
        confirmed: check.confirmed,
        port: main?.port ?? 0,
        ruOk: main?.ruOk ?? 0,
        ruTotal: main?.ruTotal ?? 0,
        foreignOk: main?.foreignOk ?? 0,
        foreignTotal: main?.foreignTotal ?? 0,
        link: main?.link ?? null,
        error: check.error,
    };
};

/** Проверка дала итог: Check-Host ответил и точек хватило. */
export const hasResult = (check: Pick<IWaveNodeCheck, 'error' | 'verdict'>) =>
    !check.error && check.verdict !== 'unknown';

/**
 * Проверка адреса, сделанная после того, как он перестал быть рабочим (since): прежние не в счёт — вернуться на
 * такой адрес можно только после новой проверки.
 */
export const afterSwitch = <T extends { at: string }>(
    check: null | T | undefined,
    since: null | string | undefined,
): null | T => (check && (!since || Date.parse(check.at) > Date.parse(since)) ? check : null);

/** Отвечает ли адрес по свежей проверке — можно ли на него переключать. */
export const switchable = (check: IWaveReserveCheck | null, now = Date.now()) =>
    !!check && check.ok && now - Date.parse(check.at) <= CHECK_FRESH_MS;
