/**
 * Wave: тот же ли сервер на резервном адресе — правила без сети и базы.
 *
 * Панель спрашивает ноду через её защищённый канал управления (тот, которым Ремна управляет нодой) по двум адресам
 * сразу: резервному и рабочему. У каждой ноды свой сертификат, а время запуска сервера (сейчас минус «работает
 * столько-то») у одной машины одно. Совпали оба — это тот же сервер. Тот же сертификат при другом времени запуска —
 * другой сервер с тем же ключом (ключ ноды скопировали на два сервера).
 */

/** Что ответил адрес на порту управления ноды. */
export type TWaveProbe =
    /** Ответила нода этой панели: сертификат и время запуска сервера (мс; null — нода не сообщила, сколько работает). */
    | { bootAt: null | number; fingerprint: string; kind: 'ok' }
    /** На порту ответили, но не нода этой панели: защищённое соединение не сложилось. */
    | { error: string; kind: 'foreign' }
    /** Не ответил: закрыт, не дошли, истекло время. */
    | { error: string; kind: 'no_answer' };

/**
 * same — тот же сервер; other — другой сервер (чужой или другая нода); not_here — по рабочему адресу нода отвечает,
 * а по этому нет: адрес, похоже, не этого сервера; unknown — сравнить не с чем.
 */
export type TWaveServerVerdict = 'not_here' | 'other' | 'same' | 'unknown';

/** Почему такой итог — код для текста в окне и Telegram. */
export type TWaveServerReason =
    | 'baseline'
    | 'foreign_tls'
    | 'no_baseline'
    | 'not_answering'
    | 'other_node'
    | 'rebooted'
    | 'same_key_other_server'
    | 'unreachable'
    | null;

/** Как нода выглядела через рабочий адрес в прошлый раз — на случай, когда рабочий сейчас не отвечает панели. */
export interface IWaveIdentityBaseline {
    at: string;
    bootAt: null | number;
    fingerprint: string;
}

/** Итог проверки «тот же сервер» для адреса. */
export interface IWaveServerCheck {
    at: string;
    /** Имя другой ноды этой панели, чей сертификат ответил на адресе (если панель его знает). */
    otherNode: null | string;
    reason: TWaveServerReason;
    verdict: TWaveServerVerdict;
}

/**
 * Насколько может разойтись время запуска, посчитанное по двум ответам одной машины: «работает столько-то» нода
 * сообщает в целых секундах, ответы приходят не одновременно, часы могут подправиться.
 */
export const BOOT_TOLERANCE_MS = 120_000;

const sameBoot = (a: null | number, b: null | number) =>
    a === null || b === null || Math.abs(a - b) <= BOOT_TOLERANCE_MS;

/** Итог по ответам резервного и рабочего адреса и по прошлому снимку ноды. */
export function serverVerdict(
    candidate: TWaveProbe,
    current: TWaveProbe,
    baseline: IWaveIdentityBaseline | null,
): { reason: TWaveServerReason; verdict: TWaveServerVerdict } {
    if (candidate.kind === 'foreign') return { verdict: 'other', reason: 'foreign_tls' };
    if (candidate.kind === 'no_answer') {
        return current.kind === 'ok'
            ? { verdict: 'not_here', reason: 'not_answering' }
            : { verdict: 'unknown', reason: 'unreachable' };
    }
    if (current.kind === 'ok') {
        if (candidate.fingerprint !== current.fingerprint)
            return { verdict: 'other', reason: 'other_node' };
        return sameBoot(candidate.bootAt, current.bootAt)
            ? { verdict: 'same', reason: null }
            : { verdict: 'other', reason: 'same_key_other_server' };
    }
    // Рабочий адрес сейчас не отвечает панели — сравниваем с тем, какой нода была в прошлый раз.
    if (!baseline) return { verdict: 'unknown', reason: 'no_baseline' };
    if (candidate.fingerprint !== baseline.fingerprint)
        return { verdict: 'other', reason: 'other_node' };
    // Сертификат тот же, а время запуска другое: сервер мог перезагрузиться — подтвердить нельзя.
    return sameBoot(candidate.bootAt, baseline.bootAt)
        ? { verdict: 'same', reason: 'baseline' }
        : { verdict: 'unknown', reason: 'rebooted' };
}

/** Может ли сценарий переключить на адрес сам: «другой сервер» и «не этого сервера» — нет. */
export const autoAllowed = (check: IWaveServerCheck | null) =>
    !check || check.verdict === 'same' || check.verdict === 'unknown';

/** Ручное переключение на такой адрес — только подтвердив «Всё равно переключить». */
export const needsForce = (check: IWaveServerCheck | null) =>
    !!check && (check.verdict === 'other' || check.verdict === 'not_here');

/** Ошибка соединения — это «ответил кто-то чужой» или «не ответил никто». */
export function probeErrorKind(error: unknown): 'foreign' | 'no_answer' {
    const code = String((error as { code?: unknown } | null)?.code ?? '');
    const message = String((error as { message?: unknown } | null)?.message ?? '');
    // Сертификат не подписан ключом этой панели, сервер не принял ключ панели, на порту не защищённое соединение.
    if (
        code.startsWith('ERR_SSL_') ||
        code.startsWith('ERR_TLS_') ||
        /CERT|SIGNATURE|ISSUER|SELF_SIGNED|LEAF/.test(code) ||
        /alert|wrong version number|certificate/i.test(message)
    )
        return 'foreign';
    return 'no_answer';
}

/** Разобрать сохранённую проверку — старые и чужие записи отбрасываем. */
export function parseServerCheck(value: unknown): IWaveServerCheck | null {
    const raw = value && typeof value === 'object' ? (value as Partial<IWaveServerCheck>) : null;
    if (!raw || typeof raw.at !== 'string') return null;
    if (!['same', 'other', 'not_here', 'unknown'].includes(String(raw.verdict))) return null;
    return {
        at: raw.at,
        verdict: raw.verdict as TWaveServerVerdict,
        reason: typeof raw.reason === 'string' ? (raw.reason as TWaveServerReason) : null,
        otherNode: typeof raw.otherNode === 'string' ? raw.otherNode : null,
    };
}

export function parseBaseline(value: unknown): IWaveIdentityBaseline | null {
    const raw =
        value && typeof value === 'object' ? (value as Partial<IWaveIdentityBaseline>) : null;
    if (!raw || typeof raw.fingerprint !== 'string' || typeof raw.at !== 'string') return null;
    return {
        at: raw.at,
        fingerprint: raw.fingerprint,
        bootAt: typeof raw.bootAt === 'number' ? raw.bootAt : null,
    };
}
