import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Wave: настройки, которые раньше задавались только в .env, а теперь — со страницы настроек панели.
 * Хранятся в wave_settings по одной строке на ключ («env:ИМЯ»). При запуске каждого процесса
 * (api, задачи, планировщик) значения из панели кладутся в process.env поверх .env — см. wave-env-overlay.
 * Секреты (токены, пароли) хранятся зашифрованными ключом из APP_SECRET.
 */
export const WAVE_ENV_ROW_PREFIX = 'env:';

export const WAVE_ENV_KEYS = {
    // Telegram
    IS_TELEGRAM_NOTIFICATIONS_ENABLED: {},
    TELEGRAM_BOT_TOKEN: { secret: true },
    TELEGRAM_BOT_API_ROOT: {},
    TELEGRAM_BOT_PROXY: { secret: true },
    TELEGRAM_NOTIFY_USERS: {},
    TELEGRAM_NOTIFY_NODES: {},
    TELEGRAM_NOTIFY_CRM: {},
    TELEGRAM_NOTIFY_SERVICE: {},
    TELEGRAM_NOTIFY_TBLOCKER: {},
    // Свой раздел Wave: интеграции (замены DNS-записей и т. п.) — чат, как у разделов Ремны.
    TELEGRAM_NOTIFY_INTEGRATIONS: {},
    // Свои ключи Wave: основной чат (чтобы помнить его, даже когда все разделы выключены)
    // и выключенные события — JSON { "user.created": false, … } поверх notifications-config.yml.
    WAVE_TELEGRAM_DEFAULT_CHAT: {},
    WAVE_NOTIFICATIONS_EVENTS: {},
    // «Расширенное оформление»: заголовки и таблицы (sendRichMessage). Старые приложения Telegram его не показывают.
    WAVE_TELEGRAM_RICH: {},
    // Вебхук
    WEBHOOK_ENABLED: {},
    WEBHOOK_URL: {},
    WEBHOOK_SECRET_HEADER: { secret: true },
    // Напоминания о пользователях
    BANDWIDTH_USAGE_NOTIFICATIONS_ENABLED: {},
    BANDWIDTH_USAGE_NOTIFICATIONS_THRESHOLD: {},
    EXPIRATION_NOTIFICATIONS_ENABLED: {},
    EXPIRATION_NOTIFICATIONS: {},
    NOT_CONNECTED_USERS_NOTIFICATIONS_ENABLED: {},
    NOT_CONNECTED_USERS_NOTIFICATIONS_AFTER_HOURS: {},
    // История трафика, вид ссылок подписки и доступ к метрикам — нарочно не здесь: меняются редко,
    // а ошибка незаметна и бьёт по всем пользователям. Они, как в Remnawave, только в .env.
    // Вход
    JWT_AUTH_LIFETIME: {},
} as const satisfies Record<string, { secret?: boolean }>;

export type TWaveEnvKey = keyof typeof WAVE_ENV_KEYS;

export const isWaveEnvKey = (key: string): key is TWaveEnvKey => key in WAVE_ENV_KEYS;

export const isWaveEnvSecret = (key: TWaveEnvKey): boolean =>
    (WAVE_ENV_KEYS[key] as { secret?: boolean }).secret === true;

const CIPHER_VERSION = 'v1:';

const cipherKey = (appSecret: string): Buffer =>
    createHash('sha256').update(`wave-settings|${appSecret}`).digest();

export function encryptWaveSecret(plain: string, appSecret: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cipherKey(appSecret), iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return CIPHER_VERSION + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function decryptWaveSecret(sealed: string, appSecret: string): string {
    if (!sealed.startsWith(CIPHER_VERSION)) throw new Error('unknown secret format');
    const raw = Buffer.from(sealed.slice(CIPHER_VERSION.length), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', cipherKey(appSecret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

/** Значение строки wave_settings: обычная строка или { enc } для секрета. */
export type TWaveEnvStored = string | { enc: string };

export function encodeWaveEnvValue(
    key: TWaveEnvKey,
    value: string,
    appSecret: string,
): TWaveEnvStored {
    return isWaveEnvSecret(key) && value !== ''
        ? { enc: encryptWaveSecret(value, appSecret) }
        : value;
}

export function decodeWaveEnvValue(stored: unknown, appSecret: string): string | null {
    if (typeof stored === 'string') return stored;
    if (
        stored &&
        typeof stored === 'object' &&
        typeof (stored as { enc?: unknown }).enc === 'string'
    ) {
        return decryptWaveSecret((stored as { enc: string }).enc, appSecret);
    }
    return null;
}
