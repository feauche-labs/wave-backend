import axios from 'axios';
import { createHmac } from 'node:crypto';
import { ProxyAgent } from 'proxy-agent';

import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { configSchema } from '@common/config/app-config';
import { PrismaService } from '@common/database/prisma.service';

import {
    encodeWaveEnvValue,
    isWaveEnvKey,
    isWaveEnvSecret,
    TWaveEnvKey,
    WAVE_ENV_KEYS,
    WAVE_ENV_ROW_PREFIX,
} from './wave-env';
import { getWaveOriginalEnv } from './wave-env-overlay';
import { tl } from './wave-language';
import { WaveRestartService } from './wave-restart.service';
import { withPremiumEmoji } from './wave-telegram-emoji';
import { richSampleText, toRichHtml } from './wave-telegram-rich';

export interface IWaveEnvItem {
    /** Значение есть (у секрета само значение не отдаём). */
    hasValue: boolean;
    /** Задано в панели — иначе берётся из .env. */
    fromPanel: boolean;
    secret: boolean;
    value: string | null;
}

/** Чат Telegram: числовой id или @имя канала, после двоеточия — номер темы. */
const TELEGRAM_TARGET = /^(-?\d+|@[A-Za-z0-9_]{4,})(:\d+)?$/;
const TELEGRAM_TARGET_KEYS: TWaveEnvKey[] = [
    'TELEGRAM_NOTIFY_USERS',
    'TELEGRAM_NOTIFY_NODES',
    'TELEGRAM_NOTIFY_CRM',
    'TELEGRAM_NOTIFY_SERVICE',
    'TELEGRAM_NOTIFY_TBLOCKER',
    'TELEGRAM_NOTIFY_INTEGRATIONS',
    'WAVE_TELEGRAM_DEFAULT_CHAT',
];
const MAX_VALUE_LENGTH = 8_192;

/** Сообщения проверки .env по-русски — то, что увидит администратор при сохранении. */
const ISSUE_RU: Record<string, string> = {
    'TELEGRAM_BOT_TOKEN is required when IS_TELEGRAM_NOTIFICATIONS_ENABLED is true':
        'Укажите токен бота — без него уведомления в Telegram не включить',
    'WEBHOOK_URL is required when WEBHOOK_ENABLED is true': 'Укажите адрес вебхука',
    'WEBHOOK_URL must start with http:// or https://':
        'Адрес вебхука должен начинаться с http:// или https://',
    'WEBHOOK_SECRET_HEADER is required when WEBHOOK_ENABLED is true':
        'Укажите секрет подписи вебхука',
    'WEBHOOK_SECRET_HEADER must be at least 32 characters long':
        'Секрет подписи вебхука — не короче 32 символов',
    'WEBHOOK_SECRET_HEADER must contain only letters and numbers':
        'Секрет подписи вебхука — только латинские буквы и цифры',
    'BANDWIDTH_USAGE_NOTIFICATIONS_THRESHOLD must contain at most 5 values':
        'Трафик: не больше 5 порогов',
    'All threshold values must be integers between 25 and 95':
        'Трафик: пороги — целые числа от 25 до 95',
    'Threshold values must be in strictly ascending order':
        'Трафик: пороги — по возрастанию, без повторов',
    'BANDWIDTH_USAGE_NOTIFICATIONS_THRESHOLD must not be empty':
        'Трафик: добавьте хотя бы один порог',
    'NOT_CONNECTED_USERS_NOTIFICATIONS_AFTER_HOURS must contain at most 3 values':
        '«Ни разу не подключались»: не больше 3 значений',
    'All hours values must be integers between 1 and 744':
        '«Ни разу не подключались»: часы — целые числа от 1 до 744',
    'Hours values must be in strictly ascending order':
        '«Ни разу не подключались»: часы — по возрастанию, без повторов',
    'NOT_CONNECTED_USERS_NOTIFICATIONS_AFTER_HOURS must not be empty':
        '«Ни разу не подключались»: добавьте хотя бы одно значение',
    'All expiration values must be non-zero integers between -744 and 744':
        'Окончание подписки: часы — целые числа от −744 до 744, кроме 0',
    'EXPIRATION_NOTIFICATIONS must contain at most 5 negative values (before expiration)':
        'Окончание подписки: не больше 5 напоминаний до окончания',
    'EXPIRATION_NOTIFICATIONS must contain at most 5 positive values (after expiration)':
        'Окончание подписки: не больше 5 напоминаний после окончания',
    'EXPIRATION_NOTIFICATIONS must not be empty':
        'Окончание подписки: добавьте хотя бы одно значение',
    'SHORT_UUID_LENGTH must be between 16 and 64': 'Длина ссылки — от 16 до 64 символов',
};

/** Wave: настройки из .env на странице настроек — чтение, проверка, сохранение и перезапуск. */
@Injectable()
export class WaveEnvService {
    private readonly logger = new Logger(WaveEnvService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly restart: WaveRestartService,
    ) {}

    public async list(): Promise<Record<TWaveEnvKey, IWaveEnvItem>> {
        const rows = await this.prisma.waveSetting.findMany({
            where: { key: { startsWith: WAVE_ENV_ROW_PREFIX } },
            select: { key: true },
        });
        const inPanel = new Set(rows.map((row) => row.key.slice(WAVE_ENV_ROW_PREFIX.length)));

        const items = {} as Record<TWaveEnvKey, IWaveEnvItem>;
        for (const key of Object.keys(WAVE_ENV_KEYS) as TWaveEnvKey[]) {
            const value = process.env[key];
            const secret = isWaveEnvSecret(key);
            items[key] = {
                value: secret ? null : (value ?? null),
                hasValue: !!value,
                fromPanel: inPanel.has(key),
                secret,
            };
        }
        return items;
    }

    /**
     * values: строка — сохранить в панели; null — убрать из панели (вернётся значение из .env).
     * Ключа нет в values — не трогаем (так секреты остаются прежними, если поле не меняли).
     */
    public async save(values: Record<string, unknown>): Promise<void> {
        const changes = this.parseChanges(values);
        if (changes.size === 0) return;

        this.validate(changes);

        const appSecret = process.env.APP_SECRET;
        if (!appSecret) throw new BadRequestException('APP_SECRET is not set');

        await this.prisma.$transaction(
            [...changes].map(([key, value]) =>
                value === null
                    ? this.prisma.waveSetting.deleteMany({
                          where: { key: WAVE_ENV_ROW_PREFIX + key },
                      })
                    : this.prisma.waveSetting.upsert({
                          where: { key: WAVE_ENV_ROW_PREFIX + key },
                          create: {
                              key: WAVE_ENV_ROW_PREFIX + key,
                              value: encodeWaveEnvValue(key, value, appSecret),
                          },
                          update: { value: encodeWaveEnvValue(key, value, appSecret) },
                      }),
            ),
        );

        this.logger.log(`Panel settings saved: ${[...changes.keys()].join(', ')}`);
        await this.restart.requestRestart('settings');
    }

    /** Пробное сообщение — с токеном из формы или с уже сохранённым. */
    public async sendTelegramTest(input: {
        chat?: unknown;
        proxy?: unknown;
        rich?: unknown;
        token?: unknown;
        topic?: unknown;
    }): Promise<void> {
        const token =
            typeof input.token === 'string' && input.token
                ? input.token
                : process.env.TELEGRAM_BOT_TOKEN;
        const chat = typeof input.chat === 'string' ? input.chat.trim() : '';
        const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
        const proxy =
            typeof input.proxy === 'string' && input.proxy
                ? input.proxy
                : process.env.TELEGRAM_BOT_PROXY;
        const apiRoot = process.env.TELEGRAM_BOT_API_ROOT || 'https://api.telegram.org';

        if (!token) throw new BadRequestException(tl('Enter the bot token', 'Укажите токен бота'));
        if (!TELEGRAM_TARGET.test(chat)) {
            throw new BadRequestException(tl('Enter the chat ID', 'Укажите ID чата'));
        }
        if (topic && !/^\d+$/.test(topic)) {
            throw new BadRequestException(tl('Topic must be a number', 'Тема — это число'));
        }

        const agent = proxy ? new ProxyAgent({ getProxyForUrl: () => proxy }) : undefined;
        if (input.rich === true) {
            // Образец расширенного оформления — тот же переводчик, что у настоящих уведомлений.
            try {
                await axios.post(
                    `${apiRoot}/bot${token}/sendRichMessage`,
                    {
                        chat_id: chat,
                        ...(topic ? { message_thread_id: Number(topic) } : {}),
                        rich_message: {
                            html: toRichHtml(richSampleText()),
                            skip_entity_detection: true,
                        },
                    },
                    { timeout: 10_000, httpAgent: agent, httpsAgent: agent },
                );
                return;
            } catch (error) {
                const description = axios.isAxiosError(error)
                    ? ((error.response?.data as { description?: string } | undefined)
                          ?.description ??
                      error.code ??
                      error.message)
                    : String(error);
                throw new BadRequestException(
                    tl(
                        `Telegram did not accept rich formatting: ${description}. Turn it off — notifications will come as usual.`,
                        `Telegram не принял расширенное оформление: ${description}. Выключите его — уведомления будут приходить как обычно.`,
                    ),
                );
            }
        }
        try {
            await axios.post(
                `${apiRoot}/bot${token}/sendMessage`,
                {
                    chat_id: chat,
                    ...(topic ? { message_thread_id: Number(topic) } : {}),
                    text: withPremiumEmoji(
                        tl(
                            '✅ <b>Wave</b>: test message. Notifications will come here.',
                            '✅ <b>Wave</b>: проверочное сообщение. Уведомления будут приходить сюда.',
                        ),
                    ),
                    parse_mode: 'HTML',
                },
                { timeout: 10_000, httpAgent: agent, httpsAgent: agent },
            );
        } catch (error) {
            const description = axios.isAxiosError(error)
                ? ((error.response?.data as { description?: string } | undefined)?.description ??
                  error.code ??
                  error.message)
                : String(error);
            throw new BadRequestException(
                tl(
                    `Telegram did not accept the message: ${description}`,
                    `Telegram не принял сообщение: ${description}`,
                ),
            );
        }
    }

    /** Пробное событие вебхука — подписано так же, как настоящие (X-Remnawave-Signature). */
    public async sendWebhookTest(input: { secret?: unknown; url?: unknown }): Promise<void> {
        const urls = (
            typeof input.url === 'string' && input.url ? input.url : (process.env.WEBHOOK_URL ?? '')
        )
            .split(',')
            .map((url) => url.trim())
            .filter(Boolean);
        const secret =
            typeof input.secret === 'string' && input.secret
                ? input.secret
                : process.env.WEBHOOK_SECRET_HEADER;

        if (urls.length === 0 || urls.some((url) => !/^https?:\/\//.test(url))) {
            throw new BadRequestException(
                tl(
                    'Enter an address starting with https://',
                    'Укажите адрес, начинающийся с https://',
                ),
            );
        }
        if (!secret)
            throw new BadRequestException(tl('Enter the signing secret', 'Укажите секрет подписи'));

        const timestamp = new Date().toISOString();
        const payload = JSON.stringify({
            scope: 'service',
            event: 'wave.test',
            timestamp,
            data: { message: 'Wave test event' },
        });
        const signature = createHmac('sha256', secret).update(payload).digest('hex');

        for (const url of urls) {
            try {
                await axios.post(url, payload, {
                    timeout: 10_000,
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Remnawave-Signature': signature,
                        'X-Remnawave-Timestamp': timestamp,
                        'User-Agent': 'Remnawave',
                    },
                });
            } catch (error) {
                const reason = axios.isAxiosError(error)
                    ? error.response
                        ? `HTTP ${error.response.status}`
                        : (error.code ?? error.message)
                    : String(error);
                throw new BadRequestException(
                    tl(
                        `${url} did not accept the event: ${reason}`,
                        `${url} не принял событие: ${reason}`,
                    ),
                );
            }
        }
    }

    private parseChanges(values: Record<string, unknown>): Map<TWaveEnvKey, string | null> {
        if (!values || typeof values !== 'object')
            throw new BadRequestException('values is required');

        const changes = new Map<TWaveEnvKey, string | null>();
        for (const [key, value] of Object.entries(values)) {
            if (!isWaveEnvKey(key)) throw new BadRequestException(`Unknown setting: ${key}`);
            if (value !== null && typeof value !== 'string') {
                throw new BadRequestException(`${key} must be a string or null`);
            }
            if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) {
                throw new BadRequestException(`${key} is too long`);
            }
            changes.set(key, value === null ? null : value.trim());
        }
        return changes;
    }

    /** Проверяем итоговую конфигурацию той же схемой, что и при запуске, — чтобы панель точно поднялась. */
    private validate(changes: Map<TWaveEnvKey, string | null>): void {
        const candidate: Record<string, string | undefined> = { ...process.env };
        for (const [key, value] of changes) {
            candidate[key] = value === null ? getWaveOriginalEnv(key) : value;
        }

        const problems: string[] = [];

        // Проверяем только то, что меняют: в .env по умолчанию стоят заглушки «change_me».
        for (const key of TELEGRAM_TARGET_KEYS) {
            if (!changes.has(key)) continue;
            const target = candidate[key];
            if (target && !TELEGRAM_TARGET.test(target)) {
                problems.push(
                    tl(
                        `Chat "${target}" is not a Telegram chat ID`,
                        `«${target}» — не похоже на ID чата Telegram`,
                    ),
                );
            }
        }

        if (candidate.WAVE_NOTIFICATIONS_EVENTS) {
            try {
                const parsed: unknown = JSON.parse(candidate.WAVE_NOTIFICATIONS_EVENTS);
                if (
                    !parsed ||
                    typeof parsed !== 'object' ||
                    Object.values(parsed).some((v) => typeof v !== 'boolean')
                ) {
                    throw new Error();
                }
            } catch {
                problems.push('WAVE_NOTIFICATIONS_EVENTS must be a JSON object of booleans');
            }
        }

        try {
            const result = configSchema.safeParse(candidate);
            if (!result.success) {
                for (const issue of result.error.issues) {
                    problems.push(tl(issue.message, ISSUE_RU[issue.message] ?? issue.message));
                }
            }
        } catch (error) {
            // Часть проверок схемы (разбор JSON-списков) бросает исключение, а не возвращает ошибку.
            problems.push(error instanceof Error ? error.message.trim() : String(error));
        }

        if (problems.length > 0) {
            throw new BadRequestException([...new Set(problems)].join('. '));
        }
    }
}
