import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WebhookLoggerQueueService } from '@queue/notifications/webhook-logger/webhook-logger.service';

import { tl } from '../wave-language';
import {
    IWaveLimiterUserState,
    WaveLimiterControlService,
    WaveLimiterSecretsService,
} from './wave-limiter-control.service';
import { WaveLimiterStoreService } from './wave-limiter-store.service';
import {
    applyLimiterOverrides,
    asRecord,
    editableSubset,
    IWaveLimiterSettings,
    LIMITER_ACTIONS,
    LIMITER_EDITABLE,
    LIMITER_ENGINE_VERSION,
    LIMITER_EVENT_TYPES,
    limiterOverrides,
    limiterSubscriptionUrl,
    normalizeLimiterSettings,
    TLimiterAction,
    WAVE_LIMITER_DEFAULTS,
} from './wave-limiter.settings';

/** Сколько хранить события и действия. */
const KEEP_DAYS = 90;
const MAX_MINUTES = 525_600;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const boundedInt = (value: unknown, fallback = 0): number => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2_147_483_647)
        throw new BadRequestException('Invalid event count');
    return value;
};

const optionalInt = (value: unknown): null | number =>
    value === undefined ? null : boundedInt(value);

/**
 * Wave: Limiter — настройки, события, действия с подписками. Движок (Go) работает дочерним процессом
 * (WaveLimiterRunnerService), берёт данные через «мост» (WaveLimiterBridgeController) и присылает события
 * подписанными запросами сюда (recordWebhook). Действия из панели и кнопки в Telegram идут через один и тот же
 * обработчик движка, поэтому состояние (исключения, сроки) общее.
 */
@Injectable()
export class WaveLimiterService {
    private readonly logger = new Logger(WaveLimiterService.name);
    private lifecycle: Promise<void> = Promise.resolve();

    constructor(
        private readonly prisma: PrismaService,
        private readonly store: WaveLimiterStoreService,
        private readonly secrets: WaveLimiterSecretsService,
        private readonly control: WaveLimiterControlService,
        private readonly webhooks: WebhookLoggerQueueService,
    ) {}

    /** Запуск, остановка и сохранение настроек — строго по очереди. */
    private async serialized<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.lifecycle;
        let release: () => void = () => undefined;
        this.lifecycle = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    public withRuntimeChange<T>(operation: () => Promise<T>): Promise<T> {
        return this.serialized(operation);
    }

    /** Включён — снять паузу движка (после запуска он стоит на паузе, пока панель не разрешит). */
    public activateStartup() {
        return this.serialized(async () => {
            const settings = await this.currentSettings();
            const health = await this.control.health();
            if (settings.enabled && health?.pauseReason) await this.control.resume();
            return this.control.health();
        });
    }

    /**
     * Выключили — остановить новые проверки. Если остались временные блокировки, движок продолжает работать
     * только ради них: подписки включатся в назначенный срок.
     */
    public pauseForStop(engineRunning: boolean, stop: () => Promise<void>) {
        return this.serialized(async () => {
            if ((await this.currentSettings()).enabled) return null;
            const paused =
                engineRunning || this.control.isProcessExpected() || (await this.control.health())
                    ? await this.control.pause()
                    : { paused: true, pendingRestores: await this.control.pendingRestores() };
            if (paused.pendingRestores === 0) await stop();
            return paused;
        });
    }

    /** Настройки панели с наложенными изменениями из Telegram. */
    private async currentSettings(): Promise<IWaveLimiterSettings> {
        const stored = await this.store.settings();
        try {
            return applyLimiterOverrides(stored, await this.control.overrides());
        } catch {
            return stored;
        }
    }

    public async settings() {
        const settings = await this.currentSettings();
        const state = await this.store.state();
        return { ...settings, ...state, engineVersion: LIMITER_ENGINE_VERSION };
    }

    public update(input: unknown) {
        return this.serialized(async () => {
            const current = await this.currentSettings();
            if (!input || typeof input !== 'object' || Array.isArray(input))
                throw new BadRequestException(
                    tl('Invalid Limiter settings.', 'Некорректные настройки Limiter.'),
                );
            const next = normalizeLimiterSettings({ ...current, ...input });
            let pauseAttempted = false;
            try {
                if (current.enabled && !next.enabled) {
                    const health = await this.control.health();
                    pauseAttempted = this.control.isProcessExpected() || health !== null;
                    const pending = pauseAttempted
                        ? (await this.control.pause()).pendingRestores
                        : await this.control.pendingRestores();
                    if (pending > 0)
                        throw new BadRequestException(
                            tl(
                                'Some subscriptions are disabled for a while. Enable them first or wait until the time is up.',
                                'Есть временно отключённые подписки. Сначала включите их или дождитесь окончания срока.',
                            ),
                        );
                }
                await this.control.applySettings(limiterOverrides(next));
                await this.store.saveSettings(next);
            } catch (error) {
                if (pauseAttempted) await this.control.resume().catch(() => undefined);
                throw error;
            }
            if (next.enabled && (await this.control.health())) await this.control.resume();
            return this.settings();
        });
    }

    /** Список изменяемых настроек движка — для сброса отдельного значения. */
    public async runtimeSettings() {
        // Движок выключен — список для «Сбросить одну настройку» просто пуст, без ошибки.
        const items = await this.control
            .call<{ Key: string }[]>('GET', '/settings')
            .catch(() => [] as { Key: string }[]);
        return items.filter((item) => item.Key !== 'UPDATE_CHECK');
    }

    public async resetSetting(input: unknown) {
        const key = asRecord(input).key;
        if (typeof key !== 'string' || (key !== '' && !LIMITER_EDITABLE[key]))
            throw new BadRequestException(tl('Unknown setting.', 'Неизвестная настройка.'));
        const items = await this.control.call<{ Display: string; Key: string }[]>(
            'POST',
            '/settings/reset',
            {
                key,
            },
        );
        await this.mirror(items);
        return {
            settings: await this.settings(),
            items: items.filter((item) => item.Key !== 'UPDATE_CHECK'),
        };
    }

    /** Записать копию значений движка в настройки панели (после сброса или изменения из Telegram). */
    private async mirror(items: { Display: string; Key: string }[]): Promise<void> {
        const values = Object.fromEntries(
            items
                .filter((item) => LIMITER_EDITABLE[item.Key] && typeof item.Display === 'string')
                .map((item) => [item.Key, item.Display]),
        );
        const stored = await this.store.settings();
        const merged = applyLimiterOverrides(stored, values);
        await this.store.saveSettings({ ...stored, ...editableSubset(merged) });
    }

    public async events() {
        const rows = await this.prisma.waveLimiterEvent.findMany({
            orderBy: { createdAt: 'desc' },
            take: 250,
        });
        const userIds = [
            ...new Set(rows.flatMap((row) => (row.userId === null ? [] : [row.userId]))),
        ];
        const users = userIds.length
            ? await this.prisma.users.findMany({
                  where: { id: { in: userIds } },
                  select: { id: true, status: true, shortUuid: true },
              })
            : [];
        const byId = new Map(users.map((user) => [user.id.toString(), user]));
        const actions = userIds.length
            ? await this.prisma.waveLimiterAction.findMany({
                  where: { userId: { in: userIds } },
                  orderBy: { createdAt: 'desc' },
                  distinct: ['userId'],
              })
            : [];
        const lastAction = new Map(actions.map((action) => [action.userId.toString(), action]));
        let states: null | Record<string, IWaveLimiterUserState> = null;
        try {
            states = await this.control.states(userIds.map(String));
        } catch {
            states = null;
        }
        return rows.map((row) => {
            const id = row.userId?.toString() ?? null;
            const user = id ? byId.get(id) : undefined;
            const action = id ? lastAction.get(id) : undefined;
            return {
                uuid: row.uuid,
                userId: id,
                userExists: !!user,
                username: row.username,
                eventType: row.eventType,
                mode: row.mode,
                deviceLimit: row.deviceLimit,
                observedCount: row.observedCount,
                uniqueIpCount: row.uniqueIpCount,
                connectionCount: row.connectionCount,
                violations24h: row.violations24h,
                ips: row.ips,
                payload: row.payload,
                occurredAt: row.occurredAt,
                createdAt: row.createdAt,
                userStatus: user?.status ?? null,
                subscriptionUrl: limiterSubscriptionUrl(user?.shortUuid),
                state: id ? (states?.[id] ?? null) : null,
                stateAvailable: states !== null,
                lastAction: action
                    ? {
                          action: action.action,
                          minutes: action.minutes,
                          source: action.source,
                          success: action.success,
                          createdAt: action.createdAt,
                          message: action.message ?? '',
                      }
                    : null,
            };
        });
    }

    public async summary() {
        const day = new Date(Date.now() - 24 * 3600_000);
        const week = new Date(Date.now() - 7 * 24 * 3600_000);
        const [count24h, countWeek, users] = await Promise.all([
            this.prisma.waveLimiterEvent.count({
                where: { eventType: 'violation_detected', createdAt: { gt: day } },
            }),
            this.prisma.waveLimiterEvent.count({
                where: { eventType: 'violation_detected', createdAt: { gt: week } },
            }),
            this.prisma.waveLimiterEvent.findMany({
                where: { eventType: 'violation_detected', createdAt: { gt: day } },
                distinct: ['userId'],
                select: { userId: true },
            }),
        ]);
        let live: unknown = null;
        try {
            live = await this.control.call('GET', '/stats');
        } catch {
            live = null;
        }
        return { count24h, countWeek, users24h: users.length, live, liveAvailable: live !== null };
    }

    public async actions() {
        const rows = await this.prisma.waveLimiterAction.findMany({
            orderBy: { createdAt: 'desc' },
            take: 250,
        });
        return rows.map((row) => ({ ...row, userId: row.userId.toString() }));
    }

    public async ignored() {
        const ids = await this.control.ignoredIds();
        const users = ids.length
            ? await this.prisma.users.findMany({
                  where: { id: { in: ids.map((id) => BigInt(id)) } },
                  select: { id: true, username: true, status: true },
              })
            : [];
        const states: Record<string, IWaveLimiterUserState> = {};
        for (let i = 0; i < ids.length; i += 250)
            Object.assign(states, await this.control.states(ids.slice(i, i + 250)));
        return users.map((user) => ({
            userId: user.id.toString(),
            username: user.username,
            status: user.status,
            ...states[user.id.toString()],
        }));
    }

    /** Действие с подпиской из панели: через тот же обработчик движка, что и кнопки в Telegram. */
    public async action(userIdParam: string, input: unknown) {
        if (!/^[1-9][0-9]{0,15}$/.test(userIdParam))
            throw new BadRequestException(
                tl('Invalid user number.', 'Некорректный номер пользователя.'),
            );
        const body = asRecord(input);
        const action = body.action;
        const minutes = body.minutes ?? 0;
        const requestId = body.requestId;
        if (
            typeof action !== 'string' ||
            !(LIMITER_ACTIONS as readonly string[]).includes(action) ||
            typeof requestId !== 'string' ||
            !UUID.test(requestId) ||
            typeof minutes !== 'number' ||
            !Number.isInteger(minutes)
        )
            throw new BadRequestException(
                tl('Unknown Limiter action.', 'Неизвестное действие Limiter.'),
            );
        const timed = action === 'disable_temp' || action === 'ignore_temp';
        if (timed ? minutes < 1 || minutes > MAX_MINUTES : minutes !== 0)
            throw new BadRequestException(
                tl(
                    'Choose a period from 1 minute to 365 days.',
                    'Укажите срок от 1 минуты до 365 дней.',
                ),
            );
        if (
            (action === 'disable' || action === 'disable_temp') &&
            !(await this.currentSettings()).enabled
        )
            throw new BadRequestException(
                tl(
                    'Limiter is off. New blocks are not available.',
                    'Limiter выключен. Новые блокировки недоступны.',
                ),
            );
        const user = await this.prisma.users.findUnique({
            where: { id: BigInt(userIdParam) },
            select: { id: true, username: true },
        });
        if (!user)
            throw new NotFoundException(tl('The user has been deleted.', 'Пользователь удалён.'));
        const id = Number(user.id);
        if (!Number.isSafeInteger(id))
            throw new BadRequestException('User ID exceeds Limiter range');

        const result = await this.control.call<Record<string, unknown>>('POST', '/actions', {
            userId: id,
            action,
            minutes,
            requestId,
        });
        let warning: string | undefined;
        try {
            await this.audit({
                userId: user.id,
                username: user.username,
                action,
                minutes,
                source: 'panel',
                success: true,
                requestId,
                message: '',
            });
            await this.forward('action', {
                user: { id, username: user.username },
                action,
                minutes,
                source: 'panel',
                success: true,
            });
        } catch {
            warning = tl(
                'Done. The action log is temporarily unavailable — refresh before acting again.',
                'Выполнено. Журнал действий временно недоступен — обновите данные перед повторным действием.',
            );
        }
        if (action === 'ignore' || action === 'unignore') {
            try {
                await this.syncPermanentIgnore(user.id.toString(), action === 'ignore');
            } catch {
                warning = tl(
                    'Done. The copy of the exceptions in the settings could not be updated.',
                    'Выполнено. Копию списка исключений в настройках обновить не удалось.',
                );
            }
        }
        return { ...result, ...(warning ? { warning } : {}) };
    }

    private async syncPermanentIgnore(userId: string, ignored: boolean): Promise<void> {
        const stored = await this.store.settings();
        const list = new Set(stored.ignoredUsers);
        if (ignored) list.add(userId);
        else list.delete(userId);
        await this.store.saveSettings({ ...stored, ignoredUsers: [...list] });
    }

    /** Переменные окружения движка: заводские значения + исключения + доступы. */
    public async runtimeConfig() {
        const settings = await this.currentSettings();
        const credentials = await this.store.credentials().catch(() => null);
        if (settings.enabled) {
            await this.control.importIgnoredUsers(settings.ignoredUsers);
            await this.control.importSettings(limiterOverrides(settings));
        }
        // Основа — заводские значения: тогда сброс отдельной настройки и в панели, и в Telegram даёт одно и то же.
        // Текущие значения движок берёт из своего хранилища (config:overrides).
        const env: Record<string, string> = {
            ...limiterOverrides(WAVE_LIMITER_DEFAULTS),
            UPDATE_CHECK: 'false',
            WHITELIST_USER_IDS: '',
            IGNORED_NODE_UUIDS: settings.ignoredNodes.join(','),
            TRAFFIC_IGNORED_NODE_UUIDS: settings.trafficIgnoredNodes.join(','),
            IP_WHITELIST: settings.ignoredIps.join(','),
            REMNADROP_TELEGRAM_NOTIFICATIONS: String(settings.telegramNotifications),
        };
        const telegram = credentials ? this.store.resolveTelegram(credentials) : null;
        if (telegram) {
            env.TELEGRAM_BOT_TOKEN = telegram.token;
            env.TELEGRAM_CHAT_ID = telegram.chatId;
            env.TELEGRAM_THREAD_ID = telegram.threadId;
            env.TELEGRAM_ADMIN_IDS = telegram.adminIds;
            if (telegram.proxy) env.TELEGRAM_PROXY = telegram.proxy;
        }
        if (credentials?.maxmindLicenseKey) env.MAXMIND_LICENSE_KEY = credentials.maxmindLicenseKey;
        env.SHARED_HWID_SQUAD_UUIDS = (credentials?.sharedHwidSquadUuids ?? []).join(',');
        return { enabled: settings.enabled, mode: settings.mode, env };
    }

    public heartbeat(error?: null | string, lastCheck?: null | string): Promise<void> {
        return this.store.heartbeat(error ?? null, lastCheck);
    }

    private async audit(entry: {
        action: string;
        message: string;
        minutes: number;
        requestId: string;
        source: string;
        success: boolean;
        userId: bigint;
        username: string;
    }): Promise<void> {
        await this.prisma.waveLimiterAction.upsert({
            where: { requestId: entry.requestId },
            create: { ...entry, message: entry.message.slice(0, 500) },
            update: {},
        });
    }

    /** Переслать событие на вебхук панели (настройки «Вебхук»), если он включён. */
    private async forward(event: string, data: Record<string, unknown>): Promise<void> {
        if (process.env.WEBHOOK_ENABLED !== 'true' || !process.env.WEBHOOK_URL) return;
        const urls = process.env.WEBHOOK_URL.split(',')
            .map((url) => url.trim())
            .filter(Boolean);
        const timestamp = new Date().toISOString();
        const payload = JSON.stringify({
            scope: 'limiter',
            event: `limiter.${event}`,
            timestamp,
            data,
        });
        if (payload.length > 65_536) return;
        await this.webhooks.sendWebhooks({ payload, timestamp }, urls);
    }

    /** Подписанное событие от движка: проверить подпись и срок, записать, переслать. */
    public async recordWebhook(raw: Buffer, signature: string, timestamp: string) {
        if (raw.length > 2 * 1024 * 1024) throw new BadRequestException('Webhook is too large');
        const age = Math.abs(Date.now() - Number(timestamp) * 1000);
        if (!/^\d{10}$/.test(timestamp) || !Number.isFinite(age) || age > 300_000)
            throw new BadRequestException('Invalid webhook timestamp');
        const expected = createHmac('sha256', this.secrets.webhookSecret)
            .update(`${timestamp}.`)
            .update(raw)
            .digest('hex');
        const provided = signature.toLowerCase().replace(/^sha256=/, '');
        if (
            !/^[0-9a-f]{64}$/.test(provided) ||
            !timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'))
        )
            throw new BadRequestException('Invalid webhook signature');
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw.toString('utf8'));
        } catch {
            throw new BadRequestException('Invalid JSON');
        }
        const payload = asRecord(parsed);
        const event = String(payload.event ?? '');
        const data = asRecord(payload.data);
        if (!(LIMITER_EVENT_TYPES as readonly string[]).includes(event))
            // Неизвестное событие (например, после обновления движка) — принимаем и пропускаем.
            return { accepted: false };
        const hash = createHash('sha256').update(`${timestamp}.`).update(raw).digest('hex');

        if (event === 'settings_changed') {
            // Читаем текущие значения, а не присланные: запоздавшее событие не должно откатить новые изменения.
            const items = await this.control.call<{ Display: string; Key: string }[]>(
                'GET',
                '/settings',
            );
            await this.mirror(items);
            await this.forward(event, {}).catch((error) =>
                this.logger.warn(`Limiter webhook: ${String(error)}`),
            );
            return { accepted: true };
        }

        const payloadUser = asRecord(payload.user);
        const userId = Number(payloadUser.user_id);
        const hasUser = event !== 'daily_report';
        if (
            hasUser &&
            (!Number.isSafeInteger(userId) ||
                userId <= 0 ||
                typeof payloadUser.username !== 'string' ||
                payloadUser.username.length > 128)
        )
            throw new BadRequestException('Invalid user ID or username');
        const user = hasUser
            ? await this.prisma.users.findUnique({
                  where: { id: BigInt(userId) },
                  select: { id: true, username: true },
              })
            : null;
        const username =
            user?.username ??
            (hasUser ? String(payloadUser.username) : tl('Daily report', 'Ежедневный отчёт'));

        if (event === 'action') {
            const action = String(data.action ?? '');
            const source = String(data.source ?? '');
            if (
                !(LIMITER_ACTIONS as readonly string[]).includes(action) ||
                !['panel', 'telegram', 'auto', 'restore'].includes(source) ||
                typeof data.success !== 'boolean'
            )
                throw new BadRequestException('Invalid Limiter action');
            const minutes = boundedInt(data.minutes);
            if (minutes > MAX_MINUTES) throw new BadRequestException('Invalid action duration');
            const requestId =
                typeof data.requestId === 'string' && UUID.test(data.requestId)
                    ? data.requestId
                    : hash;
            const message = typeof data.message === 'string' ? data.message : '';
            await this.audit({
                userId: BigInt(userId),
                username,
                action,
                minutes,
                source,
                success: data.success,
                requestId,
                message,
            });
            if (user && data.success && (action === 'ignore' || action === 'unignore'))
                await this.syncPermanentIgnore(user.id.toString(), action === 'ignore');
            await this.forward('action', {
                user: { id: userId, username },
                action: action as TLimiterAction,
                source,
                minutes,
                success: data.success,
                message: message.slice(0, 350),
            }).catch((error) => this.logger.warn(`Limiter webhook: ${String(error)}`));
            return { accepted: true };
        }

        const violation = asRecord(payload.violation);
        const ips = Array.isArray(violation.ips) ? violation.ips.slice(0, 1000) : [];
        for (const ip of ips)
            if (typeof asRecord(ip).ip !== 'string' || !isIP(String(asRecord(ip).ip)))
                throw new BadRequestException('Invalid event IP');
        const occurred =
            typeof payload.timestamp === 'string'
                ? new Date(payload.timestamp)
                : new Date(Number(timestamp) * 1000);
        if (Number.isNaN(occurred.getTime())) throw new BadRequestException('Invalid event time');
        const mode = payload.action_mode === 'auto' ? 'auto' : 'manual';
        const deviceLimit = boundedInt(violation.device_limit);
        const observedCount = boundedInt(violation.device_group_count ?? violation.ip_count);
        const uniqueIpCount = optionalInt(violation.ip_count);
        const connectionCount = optionalInt(violation.connection_count);
        const violations24h = optionalInt(violation.violation_count_24h);
        await this.prisma.waveLimiterEvent.upsert({
            where: { webhookSha256: hash },
            create: {
                userId: hasUser ? BigInt(userId) : null,
                username,
                eventType: event,
                mode,
                deviceLimit,
                observedCount,
                uniqueIpCount,
                connectionCount,
                violations24h,
                ips: ips as never,
                payload: payload as never,
                webhookSha256: hash,
                occurredAt: occurred,
            },
            update: {},
        });
        await this.forward(event, {
            user: { id: hasUser ? userId : null, username },
            violation: {
                deviceLimit,
                observedCount,
                uniqueIpCount,
                connectionCount,
                violations24h,
                ips: ips.slice(0, 100),
            },
            occurredAt: occurred.toISOString(),
            mode,
        }).catch((error) => this.logger.warn(`Limiter webhook: ${String(error)}`));
        return { accepted: true };
    }

    /** Убрать события и действия старше KEEP_DAYS дней. */
    public async cleanup(): Promise<void> {
        const before = new Date(Date.now() - KEEP_DAYS * 24 * 3600_000);
        await this.prisma.waveLimiterEvent.deleteMany({ where: { createdAt: { lt: before } } });
        await this.prisma.waveLimiterAction.deleteMany({ where: { createdAt: { lt: before } } });
    }

    /** Совместимость: игнорировать постоянно / убрать из исключений одной кнопкой. */
    public ignore(userId: string, on: boolean) {
        return this.action(userId, { action: on ? 'ignore' : 'unignore', requestId: randomUUID() });
    }
}
