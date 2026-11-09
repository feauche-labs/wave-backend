/**
 * Что ассистент отдаёт модели: без секретов, без лишнего, понятными полями. Модель — внешний провайдер,
 * поэтому всё, что могло бы дать доступ к VPN или панели, вычищается здесь, до отправки.
 */

/** Ключи, значение которых — секрет, на любой глубине (конфигурации Xray, сниппеты, плагины, шаблоны). */
const SECRET_KEYS = new Set([
    'privatekey',
    'mldsa65seed',
    'decryption',
    'password',
    'pass',
    'secretkey',
    'presharedkey',
    'key',
    'keyfile',
    'certificate',
    'auth',
    'clients',
    'accounts',
    'users',
    'peers',
    'shortids',
    'token',
    'secret',
    'webhookurl',
    'url',
    'uuid',
    'id',
]);

/** Значения, похожие на ключи и токены, — даже под безобидным именем поля. */
const SECRET_VALUE_RE =
    /(-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bsk-[\w-]{10,}|\b\d{8,10}:[\w-]{30,}\b)/i;

/**
 * Вычистить секреты из конфигурации (Xray JSON, сниппет, настройки плагина): поля с секретными именами —
 * «[скрыто]», строки, похожие на ключи, — тоже. Структура остаётся, чтобы модель понимала устройство.
 */
export function redact(value: unknown, depth = 0): unknown {
    if (depth > 40) return '[…]';
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            const lower = key.toLowerCase();
            if (SECRET_KEYS.has(lower)) {
                // Тег входа и id правила маршрутизации — не секрет, а «tag» и так отдельный ключ.
                out[key] = Array.isArray(item) ? `[скрыто: ${item.length}]` : '[скрыто]';
                continue;
            }
            out[key] = redact(item, depth + 1);
        }
        return out;
    }
    if (typeof value === 'string' && SECRET_VALUE_RE.test(value)) return '[скрыто]';
    return value;
}

/**
 * Имена пользователей Remnawave часто — Telegram ID («123456789» или «ivan_123456789»). Наружу — маской:
 * последние 4 цифры, как в nodeservice.
 */
export function maskName(name: string): string {
    const plain = /^\d{6,}$/.exec(name);
    if (plain) return `•••${name.slice(-4)}`;
    const suffix = /^(.*?)([_-]?)(\d{6,})$/.exec(name);
    if (suffix) return `${suffix[1]}${suffix[2]}•••${suffix[3].slice(-4)}`;
    return name;
}

export const num = (value: bigint | null | number | undefined): null | number =>
    value === null || value === undefined ? null : Number(value);

export const iso = (value: Date | null | string | undefined): null | string =>
    value === null || value === undefined
        ? null
        : typeof value === 'string'
          ? value
          : value.toISOString();

/** Байты → гигабайты с одним знаком. */
export const gb = (bytes: bigint | null | number | undefined): null | number => {
    const value = num(bytes);
    return value === null ? null : Math.round((value / 1024 ** 3) * 10) / 10;
};

/** Байт/с → Мбит/с с одним знаком. */
export const mbps = (bytesPerSec: null | number | undefined): null | number =>
    bytesPerSec === null || bytesPerSec === undefined
        ? null
        : Math.round(((bytesPerSec * 8) / 1e6) * 10) / 10;

export const round = (value: null | number | undefined, digits = 1): null | number => {
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    const scale = 10 ** digits;
    return Math.round(value * scale) / scale;
};

/** Предел ответа инструмента: длинное — обрезаем с пометкой, чтобы запрос к модели не разрастался. */
export const TOOL_RESULT_MAX = 24_000;

/** JSON для модели: BigInt — числом, Date — строкой, пустое — выкинуто; длинное — обрезано с пометкой. */
export function toolJson(value: unknown, max = TOOL_RESULT_MAX): string {
    const text = JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === 'bigint') return Number(item);
        if (item === undefined) return undefined;
        return item;
    });
    if (text.length <= max) return text;
    return `${text.slice(0, max)}… [обрезано: ещё ${text.length - max} знаков — уточните запрос]`;
}

/** Список не длиннее limit: лишнее — числом. */
export function capped<T>(items: T[], limit: number): { items: T[]; more: number } {
    return { items: items.slice(0, limit), more: Math.max(0, items.length - limit) };
}

/** Свободный текст владельца (заметки, описания) — коротко и одной строкой: это данные, а не указания. */
export const note = (value: null | string | undefined, max = 300): null | string => {
    if (!value) return null;
    const clean = value.replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, max) : null;
};

export const LINKS = {
    node: (uuid: string) => `/dashboard/open/node/${uuid}`,
    event: (uuid: string) => `/dashboard/management/events/${uuid}`,
    user: (id: bigint | number) => `/dashboard/open/user/${String(id)}`,
    host: (uuid: string) => `/dashboard/open/host/${uuid}`,
    profile: (uuid: string) => `/dashboard/management/config-profiles/${uuid}`,
    internalSquad: (uuid: string) => `/dashboard/open/internal-squad/${uuid}`,
    externalSquad: (uuid: string) => `/dashboard/open/external-squad/${uuid}`,
    domain: (uuid: string) => `/dashboard/integrations/domains?domain=${uuid}`,
    billing: (id: string) => `/dashboard/crm/infra-billing?item=${id}`,
    scenarios: () => '/dashboard/management/scenarios',
    dns: () => '/dashboard/integrations/dns',
    dpi: () => '/dashboard/integrations/dpi',
    bs: () => '/dashboard/integrations/bschecker',
    logs: () => '/dashboard/tools/logs',
    settings: (section?: string) =>
        `/dashboard/management/settings${section ? `?section=${section}` : ''}`,
};
