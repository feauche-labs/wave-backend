import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { decryptWaveSecret, encryptWaveSecret } from '../wave-env';
import { tl } from '../wave-language';
import { IWaveLimiterSettings, normalizeLimiterSettings } from './wave-limiter.settings';

const SETTINGS_KEY = 'limiter:settings';
const STATE_KEY = 'limiter:state';
const CREDENTIALS_KEY = 'limiter:credentials';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Доступы Limiter: свой бот или бот панели, ключ MaxMind, сквады для проверки общего HWID. */
export interface IWaveLimiterCredentials {
    maxmindLicenseKey: string;
    sharedHwidSquadUuids: string[];
    telegramAdminIds: string;
    /** Свой бот (если не бот панели). */
    telegramBotToken: string;
    telegramChatId: string;
    telegramThreadId: string;
    /** Писать через бота уведомлений панели (по умолчанию). */
    useSharedBot: boolean;
}

export interface IWaveLimiterTelegramTarget {
    adminIds: string;
    chatId: string;
    proxy: string;
    threadId: string;
    token: string;
}

const EMPTY_CREDENTIALS: IWaveLimiterCredentials = {
    useSharedBot: true,
    telegramBotToken: '',
    telegramChatId: '',
    telegramThreadId: '',
    telegramAdminIds: '',
    maxmindLicenseKey: '',
    sharedHwidSquadUuids: [],
};

const appSecret = (): string => {
    const value = process.env.APP_SECRET;
    if (!value) throw new BadRequestException('APP_SECRET is not set');
    return value;
};

/** Чат уведомлений панели «чат:тема» — из раздела «Пользователи», иначе основной чат Wave. */
function panelChat(): { chatId: string; threadId: string } {
    const raw = process.env.TELEGRAM_NOTIFY_USERS || process.env.WAVE_TELEGRAM_DEFAULT_CHAT || '';
    const [chatId = '', threadId = ''] = raw.split(':');
    return { chatId: chatId.trim(), threadId: threadId.trim() };
}

/** Есть ли бот уведомлений панели (токен задан и уведомления включены). */
export const sharedBotAvailable = (): boolean =>
    process.env.IS_TELEGRAM_NOTIFICATIONS_ENABLED === 'true' && !!process.env.TELEGRAM_BOT_TOKEN;

/**
 * Wave: где Limiter хранит своё — настройки, отметку последней проверки, зашифрованные доступы (wave_settings).
 */
@Injectable()
export class WaveLimiterStoreService {
    constructor(private readonly prisma: PrismaService) {}

    private async read(key: string): Promise<unknown> {
        return (await this.prisma.waveSetting.findUnique({ where: { key } }))?.value ?? null;
    }

    private async write(key: string, value: unknown): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value: value as never },
            update: { value: value as never },
        });
    }

    public async settings(): Promise<IWaveLimiterSettings> {
        try {
            return normalizeLimiterSettings((await this.read(SETTINGS_KEY)) ?? {});
        } catch {
            // Сохранённое не прошло проверку (например, после обновления правил) — берём значения по умолчанию
            // поверх того, что можно разобрать, а не роняем страницу.
            return normalizeLimiterSettings({});
        }
    }

    public async saveSettings(settings: IWaveLimiterSettings): Promise<void> {
        await this.write(SETTINGS_KEY, settings);
    }

    public async state(): Promise<{ lastError: null | string; lastScanAt: null | string }> {
        const value = (await this.read(STATE_KEY)) as null | {
            lastError?: null | string;
            lastScanAt?: null | string;
        };
        return { lastScanAt: value?.lastScanAt ?? null, lastError: value?.lastError ?? null };
    }

    /** Отметка работы движка: время последней проверки и последняя ошибка (null — ошибки нет). */
    public async heartbeat(error: null | string, lastCheck?: null | string): Promise<void> {
        const current = await this.state();
        const parsed = lastCheck ? new Date(lastCheck) : null;
        const date =
            parsed && !Number.isNaN(parsed.getTime()) && parsed.getUTCFullYear() > 2000
                ? parsed.toISOString()
                : current.lastScanAt;
        const next = { lastScanAt: date, lastError: error ? error.slice(0, 300) : null };
        if (next.lastScanAt === current.lastScanAt && next.lastError === current.lastError) return;
        await this.write(STATE_KEY, next);
    }

    public async credentials(): Promise<IWaveLimiterCredentials> {
        const stored = (await this.read(CREDENTIALS_KEY)) as null | { enc?: string };
        if (!stored?.enc) return { ...EMPTY_CREDENTIALS };
        try {
            return {
                ...EMPTY_CREDENTIALS,
                ...(JSON.parse(
                    decryptWaveSecret(stored.enc, appSecret()),
                ) as IWaveLimiterCredentials),
            };
        } catch {
            throw new BadRequestException(
                tl(
                    'Limiter credentials cannot be decrypted: APP_SECRET has changed. Enter them again.',
                    'Доступы Limiter не расшифровываются: изменился APP_SECRET. Введите их заново.',
                ),
            );
        }
    }

    /** Что видно в панели: без токена и ключа, только отметки «сохранён». */
    public async credentialsStatus() {
        let value: IWaveLimiterCredentials;
        let broken = false;
        try {
            value = await this.credentials();
        } catch {
            value = { ...EMPTY_CREDENTIALS };
            broken = true;
        }
        const chat = panelChat();
        const target = this.resolveTelegram(value);
        return {
            broken,
            useSharedBot: value.useSharedBot,
            sharedBotAvailable: sharedBotAvailable(),
            ownBotSaved: !!value.telegramBotToken,
            telegramChatId: value.telegramChatId,
            telegramThreadId: value.telegramThreadId,
            telegramAdminIds: value.telegramAdminIds,
            panelChatId: chat.chatId,
            panelThreadId: chat.threadId,
            telegramActive: target !== null,
            maxmindConfigured: !!value.maxmindLicenseKey,
            sharedHwidSquadUuids: value.sharedHwidSquadUuids,
        };
    }

    public async saveCredentials(input: unknown) {
        if (!input || typeof input !== 'object' || Array.isArray(input))
            throw new BadRequestException(tl('Invalid data.', 'Некорректные данные.'));
        const data = input as Partial<IWaveLimiterCredentials>;
        const saved = await this.credentials().catch(() => ({ ...EMPTY_CREDENTIALS }));
        const text = (value: unknown, fallback: string): string =>
            typeof value === 'string' ? value.trim() : fallback;
        const next: IWaveLimiterCredentials = {
            useSharedBot:
                typeof data.useSharedBot === 'boolean' ? data.useSharedBot : saved.useSharedBot,
            // Пустое поле токена или ключа — «не менять» (в браузер они не уходят).
            telegramBotToken: text(data.telegramBotToken, '') || saved.telegramBotToken,
            telegramChatId: text(data.telegramChatId, saved.telegramChatId),
            telegramThreadId: text(data.telegramThreadId, saved.telegramThreadId),
            telegramAdminIds: text(data.telegramAdminIds, saved.telegramAdminIds).replace(
                /\s/g,
                '',
            ),
            maxmindLicenseKey: text(data.maxmindLicenseKey, '') || saved.maxmindLicenseKey,
            sharedHwidSquadUuids: Array.isArray(data.sharedHwidSquadUuids)
                ? data.sharedHwidSquadUuids
                : saved.sharedHwidSquadUuids,
        };
        const bad = (en: string, ru: string): never => {
            throw new BadRequestException(tl(en, ru));
        };
        if (
            next.telegramBotToken &&
            !/^[0-9]{5,15}:[A-Za-z0-9_-]{20,200}$/.test(next.telegramBotToken)
        )
            bad(
                'This does not look like a bot token. Copy it from BotFather again.',
                'Это не похоже на токен бота. Скопируйте его из BotFather заново.',
            );
        if (next.telegramChatId && !/^-?[0-9]{1,20}$/.test(next.telegramChatId))
            bad(
                'The chat ID must be a number, e.g. -1001234567890.',
                'ID чата — число, например -1001234567890.',
            );
        if (next.telegramThreadId && !/^[1-9][0-9]{0,18}$/.test(next.telegramThreadId))
            bad('The topic ID must be a positive number.', 'ID темы — положительное число.');
        if (next.telegramAdminIds && !/^[0-9]{1,20}(,[0-9]{1,20})*$/.test(next.telegramAdminIds))
            bad(
                'Administrator IDs are numbers separated by commas.',
                'ID администраторов — числа через запятую.',
            );
        if (next.maxmindLicenseKey.length > 200)
            bad('The MaxMind key is too long.', 'Ключ MaxMind слишком длинный.');
        if (
            next.sharedHwidSquadUuids.length > 200 ||
            next.sharedHwidSquadUuids.some((id) => typeof id !== 'string' || !UUID.test(id))
        )
            bad('Unknown squad in the list.', 'В списке есть неизвестный сквад.');
        await this.write(CREDENTIALS_KEY, {
            enc: encryptWaveSecret(JSON.stringify(next), appSecret()),
        });
        return this.credentialsStatus();
    }

    /** Забыть свой бот и ключ MaxMind; вернуться к боту панели. */
    public async removeCredentials() {
        await this.prisma.waveSetting.deleteMany({ where: { key: CREDENTIALS_KEY } });
        return this.credentialsStatus();
    }

    /**
     * Куда движок пишет в Telegram. Нужны бот, чат и ID администраторов (только они могут нажимать кнопки).
     * Чего-то нет — движок работает без Telegram, события видны в панели.
     */
    public resolveTelegram(value: IWaveLimiterCredentials): IWaveLimiterTelegramTarget | null {
        const chat = panelChat();
        const shared = value.useSharedBot;
        const token = shared
            ? sharedBotAvailable()
                ? (process.env.TELEGRAM_BOT_TOKEN ?? '')
                : ''
            : value.telegramBotToken;
        const chatId = value.telegramChatId || (shared ? chat.chatId : '');
        const threadId = value.telegramChatId
            ? value.telegramThreadId
            : shared
              ? chat.threadId
              : '';
        if (!token || !chatId || !value.telegramAdminIds) return null;
        return {
            token,
            chatId,
            threadId,
            adminIds: value.telegramAdminIds,
            proxy: shared ? (process.env.TELEGRAM_BOT_PROXY ?? '') : '',
        };
    }
}
