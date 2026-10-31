import { load } from 'js-yaml';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z, ZodError } from 'zod';

import { registerAs } from '@nestjs/config';

import { YAML_MERGE_SCHEMA } from '@common/utils';
import { isProduction } from '@common/utils/startup-app';
import { EVENTS } from '@libs/contracts/constants';

const ALL_EVENTS = [
    ...Object.values(EVENTS.USER),
    ...Object.values(EVENTS.USER_HWID_DEVICES),
    ...Object.values(EVENTS.NODE),
    ...Object.values(EVENTS.SERVICE),
    ...Object.values(EVENTS.ERRORS),
    ...Object.values(EVENTS.CRM),
    ...Object.values(EVENTS.TORRENT_BLOCKER),
] as const;

const eventConfigSchema = z.object({
    telegram: z.boolean(),
    webhook: z.boolean(),
    additionalWebhookUrls: z.array(z.url()).optional(),
});

const notificationsConfigSchema = z.object({
    events: z
        .partialRecord(z.enum(ALL_EVENTS as [string, ...string[]]), eventConfigSchema)
        .nullable()
        .transform((val) => val ?? {}),
});

export type NotificationEventConfig = z.infer<typeof eventConfigSchema>;
export type NotificationsConfig = z.infer<typeof notificationsConfigSchema>;

function validateConfig(raw: unknown): NotificationsConfig {
    try {
        return notificationsConfigSchema.parse(raw);
    } catch (e) {
        if (e instanceof ZodError) {
            const errors = e.issues
                .map((err) => `❌ ${err.path.join('.')}: ${err.message}`)
                .join('\n');

            const error = new Error(`
[NotificationsConfig] Validation Errors:
${errors}

Please fix the notifications config file and restart the application.`);

            error.stack = '';
            throw error;
        }

        const error = new Error(`Notifications config error: ${e}`);
        error.stack = '';
        throw error;
    }
}

const PRODUCTION_CONFIG_PATH = '/var/lib/remnawave/configs/notifications/notifications-config.yml';

const LOCAL_CONFIG_FILENAME = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'configs/notifications/notifications-config.yml',
);

export default registerAs('notifications', (): NotificationsConfig => {
    const configPath = isProduction() ? PRODUCTION_CONFIG_PATH : LOCAL_CONFIG_FILENAME;

    if (!existsSync(configPath)) {
        return withWaveTelegramEvents({ events: {} });
    }

    const content = readFileSync(configPath, 'utf8');
    const raw = load(content, { schema: YAML_MERGE_SCHEMA });

    return withWaveTelegramEvents(validateConfig(raw));
});

/** Wave: события, выключенные для Telegram на странице настроек (WAVE_NOTIFICATIONS_EVENTS), — поверх файла. */
function withWaveTelegramEvents(config: NotificationsConfig): NotificationsConfig {
    let overrides: Record<string, boolean> = {};
    try {
        overrides = JSON.parse(process.env.WAVE_NOTIFICATIONS_EVENTS || '{}');
    } catch {
        overrides = {};
    }
    for (const [event, telegram] of Object.entries(overrides)) {
        if (typeof telegram !== 'boolean' || !(ALL_EVENTS as readonly string[]).includes(event))
            continue;
        const current = config.events[event as keyof typeof config.events];
        config.events[event as keyof typeof config.events] = {
            webhook: current?.webhook ?? true,
            additionalWebhookUrls: current?.additionalWebhookUrls,
            telegram,
        };
    }
    // О связи с нодой в Telegram пишет мониторинг Wave (с подтверждением, без «дребезга»), об оплатах — биллинг
    // Wave: свои сообщения Ремны об этом выключены, иначе пришло бы два. В вебхук они уходят как раньше.
    for (const event of [
        EVENTS.NODE.CONNECTION_LOST,
        EVENTS.NODE.CONNECTION_RESTORED,
        ...Object.values(EVENTS.CRM),
    ]) {
        const current = config.events[event];
        config.events[event] = {
            webhook: current?.webhook ?? true,
            additionalWebhookUrls: current?.additionalWebhookUrls,
            telegram: false,
        };
    }
    return config;
}
