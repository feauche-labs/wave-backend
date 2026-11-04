/** Wave: подключённые внешние сервисы — проверки (DPI Checker, BS Checker) и DNS (Cloudflare, REG.RU). */

export const WAVE_INTEGRATIONS = ['dpi', 'bschecker', 'cloudflare', 'regru'] as const;

export type TWaveIntegration = (typeof WAVE_INTEGRATIONS)[number];

export const isWaveIntegration = (value: string): value is TWaveIntegration =>
    (WAVE_INTEGRATIONS as readonly string[]).includes(value);

/** Доступы: ключ API (DPI, BS, токен Cloudflare) или логин и пароль API (REG.RU). */
export interface IWaveIntegrationCredentials {
    apiKey?: string;
    password?: string;
    username?: string;
}

/** Что видно в панели о подключении — без доступов. */
export interface IWaveIntegrationStatus {
    /** Баланс словами сервиса: доллары у DPI Checker, Cred у BS Checker. */
    balance: null | string;
    checkedAt: null | string;
    connected: boolean;
    /** Домены аккаунта (Cloudflare, REG.RU). */
    domains: string[];
    provider: TWaveIntegration;
}

/** Доступы и отпечаток: изменились ли доступы между чтением и записью (подключили другой аккаунт). */
export interface IWaveIntegrationSession {
    credentials: IWaveIntegrationCredentials;
    identity: string;
}

export const emptyIntegrationStatus = (provider: TWaveIntegration): IWaveIntegrationStatus => ({
    provider,
    connected: false,
    checkedAt: null,
    domains: [],
    balance: null,
});
