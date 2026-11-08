import { BlockList, isIP } from 'node:net';
import { domainToASCII } from 'node:url';

/**
 * Wave: правила раздела «Домены» без сети и базы — разбор введённых имён, зона, адреса Cloudflare, беда и цвет
 * сертификата, когда что сообщать в Telegram, разбор справок реестра (RDAP и WHOIS).
 */

export const DAY_MS = 86_400_000;
/** Сколько доменов можно завести. */
export const DOMAINS_LIMIT = 100;
/** Красный — меньше 3 дней. */
export const BAD_DAYS = 3;
/** Оранжевый — 14 дней и меньше. */
export const SOON_DAYS = 14;
/** Когда писать в Telegram: осталось столько дней или меньше. */
export const NOTICE_STEPS = [14, 7, 3, 1] as const;

export type TWaveDomainSource = 'billing' | 'dns' | 'host' | 'manual' | 'panel' | 'sub';
export type TWaveCertError = 'dns' | 'other' | 'refused' | 'timeout' | 'tls';
export type TWaveCertProblem = 'chain' | 'expired' | 'mismatch' | 'untrusted' | TWaveCertError;
export type TWaveDomainTone = 'bad' | 'ok' | 'soon';
export type TWaveCheckKind = 'front' | 'server';

export interface IWaveCertInfo {
    fingerprint: string;
    issuer: string;
    names: string[];
    notAfter: string;
    notBefore: string;
    selfSigned: boolean;
}

/** Итог одной проверки сертификата (хранится в wave_domains.front / server). */
export interface IWaveCertCheck {
    /** Адрес, на котором смотрели сертификат. */
    address: null | string;
    /** Сколько адресов у имени в DNS (у проверки на сервере — 1). */
    addresses: number;
    at: string;
    cert: IWaveCertInfo | null;
    /** Адрес — Cloudflare: виден сертификат Cloudflare, а не сервера. */
    cloudflare: boolean;
    error: null | TWaveCertError;
    /** Сертификат подходит к имени. */
    nameOk: boolean;
    /** Код Node, почему сертификату не доверяют (UNABLE_TO_VERIFY_LEAF_SIGNATURE …); null — доверяют. */
    trustError: null | string;
}

// ── Имена ────────────────────────────────────────────────────────────────────────────

export type TWaveNameError = 'invalid' | 'ip' | 'local' | 'port' | 'wildcard';

/**
 * Имя и порт из того, что вставили: «site.ru», «site.ru:8443», «https://site.ru/path». Строчными, без точки на конце,
 * IDN — в punycode. IP, localhost и «*.site.ru» — отказ.
 */
export function parseDomain(
    raw: string,
): { error: TWaveNameError } | { name: string; port: number } {
    let value = raw.trim().toLowerCase();
    if (!value) return { error: 'invalid' };
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    value = value.split(/[/?#]/)[0];
    value = value.slice(value.lastIndexOf('@') + 1);
    let port = 443;
    if (value.startsWith('[')) return { error: 'ip' };
    const colon = value.lastIndexOf(':');
    if (colon !== -1) {
        const tail = value.slice(colon + 1);
        if (value.indexOf(':') !== colon) return { error: isIP(value) ? 'ip' : 'invalid' };
        if (!/^\d{1,5}$/.test(tail)) return { error: 'port' };
        port = Number(tail);
        if (port < 1 || port > 65_535) return { error: 'port' };
        value = value.slice(0, colon);
    }
    value = value.replace(/\.+$/, '');
    if (value.includes('*')) return { error: 'wildcard' };
    if (isIP(value)) return { error: 'ip' };
    const ascii = domainToASCII(value);
    if (!ascii) return { error: 'invalid' };
    if (ascii === 'localhost' || ascii.endsWith('.localhost') || ascii.endsWith('.local'))
        return { error: 'local' };
    if (!isHostName(ascii)) return { error: 'invalid' };
    return { name: ascii, port };
}

/** Имя в DNS: от двух частей, каждая 1–63 знака из латиницы, цифр и дефиса, окончание — не число. */
export function isHostName(name: string): boolean {
    if (name.length > 253) return false;
    const labels = name.split('.');
    if (labels.length < 2) return false;
    if (/^\d+$/.test(labels[labels.length - 1])) return false;
    return labels.every((label) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(label));
}

/** Разбор списка: по строкам, пробелам, запятым и точкам с запятой; повторы убраны. */
export function parseDomainList(text: string): {
    invalid: { reason: TWaveNameError; value: string }[];
    valid: { name: string; port: number }[];
} {
    const valid: { name: string; port: number }[] = [];
    const invalid: { reason: TWaveNameError; value: string }[] = [];
    const seen = new Set<string>();
    for (const value of text.split(/[\s,;]+/).filter(Boolean)) {
        const parsed = parseDomain(value);
        if ('error' in parsed) {
            invalid.push({ value: value.slice(0, 120), reason: parsed.error });
            continue;
        }
        const key = `${parsed.name}:${parsed.port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        valid.push(parsed);
    }
    return { valid, invalid };
}

/** Имя хоста из адреса панели или подписки: «sub.site.ru/api/sub» → «sub.site.ru»; не имя — null. */
export function hostOf(value: null | string | undefined): null | string {
    if (!value || value.trim() === '*') return null;
    const parsed = parseDomain(value);
    return 'error' in parsed ? null : parsed.name;
}

/** Двухчастные окончания, где домен — три части (site.co.uk, site.msk.ru). */
const TWO_PART_SUFFIXES = new Set([
    'ac.uk',
    'co.uk',
    'gov.uk',
    'ltd.uk',
    'me.uk',
    'net.uk',
    'org.uk',
    'plc.uk',
    'com.au',
    'net.au',
    'org.au',
    'co.nz',
    'net.nz',
    'org.nz',
    'co.jp',
    'ne.jp',
    'or.jp',
    'com.br',
    'net.br',
    'com.cn',
    'net.cn',
    'org.cn',
    'com.tr',
    'net.tr',
    'org.tr',
    'com.ua',
    'in.ua',
    'kiev.ua',
    'net.ua',
    'org.ua',
    'com.ru',
    'msk.ru',
    'net.ru',
    'org.ru',
    'pp.ru',
    'spb.ru',
    'msk.su',
    'spb.su',
    'com.kz',
    'org.kz',
    'com.by',
    'co.il',
    'org.il',
    'co.za',
    'com.mx',
    'com.ar',
    'com.sg',
    'com.hk',
    'com.tw',
    'co.in',
    'net.in',
    'org.in',
    'co.kr',
    'or.kr',
    'com.my',
    'com.ph',
    'com.vn',
    'co.id',
    'com.pl',
    'net.pl',
    'org.pl',
]);

/** Зона (регистрируемый домен): известная зона из DNS-аккаунтов, иначе две последние части (три — у site.co.uk). */
export function zoneOf(name: string, known: string[] = []): string {
    const own = known
        .filter((zone) => name === zone || name.endsWith(`.${zone}`))
        .sort((a, b) => b.length - a.length)[0];
    if (own) return own;
    const labels = name.split('.');
    if (labels.length <= 2) return name;
    const last2 = labels.slice(-2).join('.');
    return TWO_PART_SUFFIXES.has(last2) && labels.length >= 3 ? labels.slice(-3).join('.') : last2;
}

// ── Хосты Ремны ──────────────────────────────────────────────────────────────────

/** Хост для «Доменов»: адрес, порт, SNI и защита (TLS у хоста или у входа профиля). */
export interface IWaveHostRow {
    address: string;
    port: number;
    remark: string;
    /** tls, reality, none… */
    security: string;
    sni: null | string;
}

export interface IWaveDomainUse {
    kind: 'host' | 'panel' | 'sub';
    /** Имя хоста (для хостов). */
    label: string;
    /**
     * Хост на Reality: address — домен его адреса (своего сертификата там нет, проверка видит сайт маскировки);
     * site — домен его маскировки (SNI), если это свой сайт на ноде: сертификат у него настоящий.
     */
    reality?: 'address' | 'site';
}

/** Первое имя из SNI хоста (бывает список через запятую). */
export const sniName = (sni: null | string) => (sni ?? '').split(',')[0].trim().toLowerCase();

/** Где домен используется хостами: у TLS — по SNI или адресу; у Reality — адрес и свой сайт маскировки (SNI). */
export function hostUses(hosts: IWaveHostRow[], name: string): IWaveDomainUse[] {
    const uses: IWaveDomainUse[] = [];
    const add = (label: string, reality?: 'address' | 'site') => {
        if (!uses.some((use) => use.label === label && use.reality === reality))
            uses.push({ kind: 'host', label, ...(reality ? { reality } : {}) });
    };
    for (const host of hosts) {
        const sni = sniName(host.sni);
        if (host.security === 'reality') {
            if (host.address === name) add(host.remark, 'address');
            if (sni === name) add(host.remark, 'site');
        } else if ((sni || host.address) === name) add(host.remark);
    }
    return uses;
}

/**
 * Хосты для «Найти в панели»: TLS-хосты (имя — SNI, иначе адрес; адрес-IP — «Адрес сервера») и свои сайты
 * маскировки хостов на Reality (SNI в своей зоне — сертификат настоящий). Адреса хостов на Reality не предлагаем:
 * своего сертификата там нет; их имена — чтобы не предлагать и записи DNS, что ведут туда.
 */
export function hostCandidates(
    hosts: IWaveHostRow[],
    own: (name: string) => boolean,
): {
    items: {
        label: string;
        name: string;
        port: number;
        reality?: boolean;
        serverAddress: null | string;
    }[];
    realityAddresses: string[];
    skipped: string[];
} {
    const items: {
        label: string;
        name: string;
        port: number;
        reality?: boolean;
        serverAddress: null | string;
    }[] = [];
    const skipped: string[] = [];
    const addresses = new Set<string>();
    const push = (item: (typeof items)[number]) => {
        if (!items.some((row) => row.name === item.name && row.port === item.port))
            items.push(item);
    };
    for (const host of hosts) {
        if (host.security === 'reality') {
            if (!('error' in parseDomain(host.address))) addresses.add(host.address);
            if (!skipped.includes(host.remark)) skipped.push(host.remark);
            const site = parseDomain(sniName(host.sni));
            if (!('error' in site) && own(site.name))
                push({
                    name: site.name,
                    port: host.port,
                    serverAddress: host.address !== site.name ? host.address : null,
                    label: host.remark,
                    reality: true,
                });
            continue;
        }
        if (host.security !== 'tls') continue;
        const parsed = parseDomain(sniName(host.sni) || host.address);
        if ('error' in parsed) continue;
        push({
            name: parsed.name,
            port: host.port,
            serverAddress: isIP(host.address) ? host.address : null,
            label: host.remark,
        });
    }
    for (const item of items) addresses.delete(item.name);
    return { items, skipped, realityAddresses: [...addresses] };
}

// ── Cloudflare ──────────────────────────────────────────────────────────────────────

/** Адреса Cloudflare (официальный список cloudflare.com/ips). */
const CLOUDFLARE = (() => {
    const list = new BlockList();
    for (const net of [
        '173.245.48.0/20',
        '103.21.244.0/22',
        '103.22.200.0/22',
        '103.31.4.0/22',
        '141.101.64.0/18',
        '108.162.192.0/18',
        '190.93.240.0/20',
        '188.114.96.0/20',
        '197.234.240.0/22',
        '198.41.128.0/17',
        '162.158.0.0/15',
        '104.16.0.0/13',
        '104.24.0.0/14',
        '172.64.0.0/13',
        '131.0.72.0/22',
    ]) {
        const [address, prefix] = net.split('/');
        list.addSubnet(address, Number(prefix), 'ipv4');
    }
    for (const net of [
        '2400:cb00::/32',
        '2606:4700::/32',
        '2803:f800::/32',
        '2405:b500::/32',
        '2405:8100::/32',
        '2a06:98c0::/29',
        '2c0f:f248::/32',
    ]) {
        const [address, prefix] = net.split('/');
        list.addSubnet(address, Number(prefix), 'ipv6');
    }
    return list;
})();

export function isCloudflare(address: null | string): boolean {
    const family = address ? isIP(address) : 0;
    if (!address || !family) return false;
    return CLOUDFLARE.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

// ── Беда и цвет ──────────────────────────────────────────────────────────────────────

/** Целых дней до даты; меньше нуля — дата прошла. */
export const daysLeft = (iso: string, now = Date.now()) =>
    Math.floor((Date.parse(iso) - now) / DAY_MS);

/**
 * Что не так с сертификатом. На сервере за Cloudflare «не доверяют» не беда: там нормальны сертификат Origin CA
 * Cloudflare и свой — Cloudflare их принимает; беда только истёкший и чужой.
 */
export function certProblem(
    check: IWaveCertCheck,
    kind: TWaveCheckKind,
    now = Date.now(),
): null | TWaveCertProblem {
    if (check.error) return check.error;
    if (!check.cert) return 'other';
    if (Date.parse(check.cert.notAfter) <= now) return 'expired';
    if (!check.nameOk) return 'mismatch';
    if (kind === 'server' || !check.trustError) return null;
    if (check.trustError === 'CERT_HAS_EXPIRED') return null;
    if (check.trustError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') return 'chain';
    return 'untrusted';
}

export function dayTone(days: null | number): TWaveDomainTone {
    if (days === null) return 'ok';
    if (days < BAD_DAYS) return 'bad';
    return days <= SOON_DAYS ? 'soon' : 'ok';
}

const RANK: Record<TWaveDomainTone, number> = { bad: 0, soon: 1, ok: 2 };

export const worstTone = (...tones: TWaveDomainTone[]): TWaveDomainTone =>
    tones.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), 'ok');

export const toneRank = (tone: TWaveDomainTone) => RANK[tone];

export interface IWaveCertState {
    days: null | number;
    problem: null | TWaveCertProblem;
    tone: TWaveDomainTone;
}

export function certState(
    check: IWaveCertCheck,
    kind: TWaveCheckKind,
    now = Date.now(),
): IWaveCertState {
    const problem = certProblem(check, kind, now);
    const days = check.cert ? daysLeft(check.cert.notAfter, now) : null;
    return { problem, days, tone: problem ? 'bad' : dayTone(days) };
}

/** У проверки «видят посетители» нет адреса в DNS, а адрес сервера задан — это не беда: проверяем по адресу сервера. */
export const frontSkipped = (front: IWaveCertCheck | null, server: IWaveCertCheck | null) =>
    !!front && !!server && front.error === 'dns';

/** Срок для сортировки: беда без даты — раньше всех. */
export const sortDays = (state: IWaveCertState) =>
    state.problem && state.problem !== 'expired' ? -100_000 : (state.days ?? 100_000);

// ── Telegram: когда что сообщать ────────────────────────────────────────────────────

/** Что уже сообщено по одному сертификату (или сроку домена). */
export interface IWaveNoticeState {
    /** Конец срока, о котором предупреждали. */
    cert?: null | string;
    /** Беда, о которой сообщили. */
    problem?: null | string;
    /** Пороги, о которых сообщили (0 — истёк). */
    steps?: number[];
}

export type TWaveNotice =
    | { days: number; kind: 'days' }
    | { kind: 'expired' }
    | { kind: 'problem'; problem: TWaveCertProblem }
    | { kind: 'recovered' }
    | { kind: 'renewed' };

/**
 * Одно сообщение за раз (следующее — на следующем шаге планировщика). Беда — только подтверждённая (вторая проверка
 * подряд); после неё — «снова в порядке». Порог — одно сообщение с самым близким из пройденных. «Обновлён» — только
 * если о прежнем сроке уже предупреждали.
 */
export function nextNotice(
    input: {
        confirmed: boolean;
        end: null | string;
        now: number;
        problem: null | TWaveCertProblem;
    },
    previous: IWaveNoticeState,
): { notice: null | TWaveNotice; state: IWaveNoticeState } {
    const state: IWaveNoticeState = {
        cert: previous.cert ?? null,
        problem: previous.problem ?? null,
        steps: [...(previous.steps ?? [])],
    };
    const problem = input.problem === 'expired' ? null : input.problem;
    if (problem) {
        if (!input.confirmed || state.problem === problem) return { notice: null, state };
        return { notice: { kind: 'problem', problem }, state: { ...state, problem } };
    }
    if (state.problem) {
        state.problem = null;
        // Был «не открылся», а теперь открылся, но сертификат истёк, — сразу про истёкший.
        if (input.problem !== 'expired') return { notice: { kind: 'recovered' }, state };
    }
    if (!input.end) return { notice: null, state };
    if (state.cert !== input.end) {
        const warned = !!state.cert && (state.steps ?? []).length > 0;
        const later = !!state.cert && Date.parse(input.end) > Date.parse(state.cert);
        state.cert = input.end;
        state.steps = [];
        if (warned && later) return { notice: { kind: 'renewed' }, state };
    }
    const steps = state.steps ?? [];
    const days = daysLeft(input.end, input.now);
    if (days < 0) {
        if (steps.includes(0)) return { notice: null, state };
        return { notice: { kind: 'expired' }, state: { ...state, steps: [0, ...NOTICE_STEPS] } };
    }
    const reached = NOTICE_STEPS.filter((step) => days <= step);
    if (!reached.length) return { notice: null, state };
    const closest = Math.min(...reached);
    if (steps.includes(closest)) return { notice: null, state };
    return {
        notice: { kind: 'days', days },
        state: { ...state, steps: [...new Set([...steps, ...reached])].sort((a, b) => b - a) },
    };
}

export const sameNoticeState = (a: IWaveNoticeState, b: IWaveNoticeState) =>
    (a.cert ?? null) === (b.cert ?? null) &&
    (a.problem ?? null) === (b.problem ?? null) &&
    JSON.stringify([...(a.steps ?? [])].sort()) === JSON.stringify([...(b.steps ?? [])].sort());

// ── Справка реестра ──────────────────────────────────────────────────────────────────

/** RDAP: конец срока (событие expiration) и имя регистратора (entities с ролью registrar). */
export function parseRdap(json: unknown): { expiresAt: null | string; registrar: null | string } {
    const root = (json ?? {}) as { entities?: unknown; events?: unknown };
    const events = Array.isArray(root.events) ? root.events : [];
    const expiration = events.find(
        (event: { eventAction?: unknown }) =>
            typeof event?.eventAction === 'string' &&
            event.eventAction.toLowerCase() === 'expiration',
    ) as { eventDate?: unknown } | undefined;
    const date =
        typeof expiration?.eventDate === 'string' ? Date.parse(expiration.eventDate) : Number.NaN;
    return {
        expiresAt: Number.isFinite(date) ? new Date(date).toISOString() : null,
        registrar: rdapRegistrar(root.entities),
    };
}

function rdapRegistrar(entities: unknown, depth = 0): null | string {
    if (!Array.isArray(entities) || depth > 3) return null;
    for (const entity of entities as {
        entities?: unknown;
        handle?: unknown;
        roles?: unknown;
        vcardArray?: unknown;
    }[]) {
        if (Array.isArray(entity?.roles) && entity.roles.includes('registrar')) {
            const card = Array.isArray(entity.vcardArray) ? entity.vcardArray[1] : null;
            const fn = Array.isArray(card)
                ? (card as unknown[][]).find((row) => Array.isArray(row) && row[0] === 'fn')
                : null;
            const name = fn && typeof fn[3] === 'string' ? fn[3].trim() : '';
            if (name) return name.slice(0, 120);
        }
        const nested = rdapRegistrar(entity?.entities, depth + 1);
        if (nested) return nested;
    }
    return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Дата из справки WHOIS: ISO, «2027-01-15T21:00:00Z», «15.01.2027», «2027.01.15», «15-jan-2027». */
export function parseLooseDate(raw: string): null | string {
    const value = raw.trim();
    let match = /^(\d{4})[.\-/](\d{2})[.\-/](\d{2})(.*)$/.exec(value);
    if (match) {
        // Время — только если идёт сразу за датой («T21:00:00Z» или « 21:00:00»); без пояса — это UTC.
        const time = /^[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(z|[+-]\d{2}:?\d{2})?/i.exec(match[4]);
        const zone = (time?.[2] ?? 'Z').toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
        const iso = `${match[1]}-${match[2]}-${match[3]}${time ? `T${time[1]}${zone}` : ''}`;
        const parsed = Date.parse(iso);
        return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
    }
    match = /^(\d{2})[.\-/](\d{2})[.\-/](\d{4})/.exec(value);
    if (match) {
        const time = Date.parse(`${match[3]}-${match[2]}-${match[1]}`);
        return Number.isFinite(time) ? new Date(time).toISOString() : null;
    }
    match = /^(\d{1,2})[-\s]([a-z]{3})[a-z]*[-\s](\d{4})/i.exec(value);
    if (match) {
        const month = MONTHS.indexOf(match[2].toLowerCase());
        if (month === -1) return null;
        return new Date(Date.UTC(Number(match[3]), month, Number(match[1]))).toISOString();
    }
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

const WHOIS_MISSING =
    /^(?:%+\s*)?(?:no match|not found|no entries found|no data found|domain not found|nothing found|no object found)|status:\s*(?:free|available)|is available for registration/im;

/** Ответ WHOIS: есть ли домен, конец срока (paid-till у .ru, Expiry Date у прочих) и регистратор. */
export function parseWhois(text: string): {
    expiresAt: null | string;
    found: boolean;
    registrar: null | string;
} {
    if (!text.trim() || WHOIS_MISSING.test(text))
        return { found: false, expiresAt: null, registrar: null };
    const fields = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
        const match = /^\s*([a-z][a-z /-]*?)\s*:\s*(.+?)\s*$/i.exec(line);
        if (!match) continue;
        const key = match[1].toLowerCase();
        if (!fields.has(key)) fields.set(key, match[2]);
    }
    const keys = [
        'paid-till',
        'registry expiry date',
        'registrar registration expiration date',
        'expiration date',
        'expiry date',
        'expire date',
        'expires on',
        'expires',
        'expiration time',
        'renewal date',
    ];
    let expiresAt: null | string = null;
    for (const key of keys) {
        const value = fields.get(key);
        const parsed = value ? parseLooseDate(value) : null;
        if (parsed) {
            expiresAt = parsed;
            break;
        }
    }
    const registrar = fields.get('registrar') ?? fields.get('sponsoring registrar') ?? null;
    return { found: true, expiresAt, registrar: registrar ? registrar.slice(0, 120) : null };
}
