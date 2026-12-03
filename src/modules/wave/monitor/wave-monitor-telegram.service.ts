import axios, { AxiosInstance } from 'axios';
import { ProxyAgent } from 'proxy-agent';

import { Injectable, Logger } from '@nestjs/common';

import { withPremiumEmoji } from '../wave-telegram-emoji';
import { IWaveIncidentTelegram } from './wave-incidents.service';

/**
 * Какие сообщения мониторинга слать — выключатели в карточке Telegram («Ноды»), ключи wave.* в
 * WAVE_NOTIFICATIONS_EVENTS. Старые ключи Ремны о связи с нодой тоже учитываем: их события заменены нашими.
 */
export type TWaveTelegramEvent =
    | 'wave.billing_overdue'
    | 'wave.billing_soon'
    | 'wave.bs_down'
    | 'wave.bs_up'
    | 'wave.channel_high'
    | 'wave.cpu_high'
    | 'wave.dns_auto'
    | 'wave.dns_failed'
    | 'wave.dns_manual'
    | 'wave.domains'
    | 'wave.dpi_result'
    | 'wave.mem_high'
    | 'wave.node_blocked'
    | 'wave.node_down'
    | 'wave.node_up'
    | 'wave.online_drop'
    | 'wave.reminder'
    | 'wave.reserve_switched'
    | 'wave.scenario'
    | 'wave.server_down'
    | 'wave.wave';

const LEGACY: Partial<Record<TWaveTelegramEvent, string>> = {
    'wave.node_down': 'node.connection_lost',
    'wave.node_up': 'node.connection_restored',
};

interface ITarget {
    chatId: string;
    http: AxiosInstance;
    threadId?: number;
}

/**
 * Wave: сообщения мониторинга в Telegram — свой небольшой отправитель (нужен номер сообщения: «Восстановление»
 * приходит ответом, сообщение волны правится). Бот, прокси и чат — те же, что у уведомлений Ремны (раздел «Ноды»).
 * Отправки идут строго по очереди: правка волны не обгонит её первое сообщение.
 */
@Injectable()
export class WaveMonitorTelegramService {
    private readonly logger = new Logger(WaveMonitorTelegramService.name);
    private chain: Promise<unknown> = Promise.resolve();
    private target: ITarget | null | undefined;
    private toggles: Record<string, unknown> | undefined;
    /** Чей чат: мониторинг пишет в чат нод, биллинг — в чат оплат (WaveBillingTelegramService). */
    protected readonly chatEnv: string = 'TELEGRAM_NOTIFY_NODES';

    /** Включено ли сообщение этого вида (по умолчанию — да). */
    public isOn(event: TWaveTelegramEvent): boolean {
        if (!this.resolveTarget()) return false;
        if (this.toggles === undefined) {
            try {
                this.toggles = JSON.parse(process.env.WAVE_NOTIFICATIONS_EVENTS || '{}');
            } catch {
                this.toggles = {};
            }
        }
        const toggles = this.toggles as Record<string, unknown>;
        if (toggles[event] === false) return false;
        const legacy = LEGACY[event];
        return !(legacy && toggles[legacy] === false);
    }

    /** Поставить задачу в очередь отправки; ошибки пишутся в журнал и дальше не идут. */
    public enqueue(task: () => Promise<void>): void {
        this.chain = this.chain
            .then(task)
            .catch((error: unknown) =>
                this.logger.warn(
                    `Telegram: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
    }

    /** Дождаться, пока очередь опустеет (для проверок). */
    public async idle(): Promise<void> {
        await this.chain;
    }

    public async send(
        text: string,
        opts: { replyTo?: IWaveIncidentTelegram | null; silent?: boolean } = {},
    ): Promise<IWaveIncidentTelegram | null> {
        const target = this.resolveTarget();
        if (!target) return null;
        const reply = opts.replyTo?.chatId === target.chatId ? opts.replyTo : null;
        const payload: Record<string, unknown> = {
            chat_id: target.chatId,
            text: withPremiumEmoji(text),
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            disable_notification: !!opts.silent,
        };
        if (target.threadId) payload.message_thread_id = target.threadId;
        if (reply) {
            payload.reply_parameters = {
                message_id: reply.messageId,
                allow_sending_without_reply: true,
            };
        }
        const { data } = await target.http.post<{ result?: { message_id?: number } }>(
            '/sendMessage',
            payload,
        );
        const messageId = data.result?.message_id;
        if (!messageId) return null;
        return {
            chatId: target.chatId,
            messageId,
            ...(target.threadId ? { threadId: target.threadId } : {}),
        };
    }

    public async edit(ref: IWaveIncidentTelegram, text: string): Promise<void> {
        const target = this.resolveTarget();
        if (!target || ref.chatId !== target.chatId) return;
        try {
            await target.http.post('/editMessageText', {
                chat_id: ref.chatId,
                message_id: ref.messageId,
                text: withPremiumEmoji(text),
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
            });
        } catch (error) {
            // «message is not modified» — текст не поменялся, это не ошибка.
            const description = axios.isAxiosError(error)
                ? String((error.response?.data as { description?: string })?.description ?? '')
                : '';
            if (!description.includes('message is not modified')) throw error;
        }
    }

    /**
     * Бот и чат из настроек (те же, что у уведомлений Ремны): берутся при запуске процесса — настройки Telegram
     * применяются перезапуском панели.
     */
    private resolveTarget(): ITarget | null {
        if (this.target !== undefined) return this.target;
        const env = process.env;
        const token = env.TELEGRAM_BOT_TOKEN;
        const [chatId, thread] = (env[this.chatEnv] ?? '').split(':');
        if (env.IS_TELEGRAM_NOTIFICATIONS_ENABLED !== 'true' || !token || !chatId) {
            this.target = null;
            return null;
        }
        const apiRoot = (env.TELEGRAM_BOT_API_ROOT || 'https://api.telegram.org').replace(
            /\/+$/,
            '',
        );
        const proxy = env.TELEGRAM_BOT_PROXY;
        const agent = proxy ? new ProxyAgent({ getProxyForUrl: () => proxy }) : undefined;
        this.target = {
            chatId,
            threadId: thread && Number.isInteger(Number(thread)) ? Number(thread) : undefined,
            http: axios.create({
                baseURL: `${apiRoot}/bot${token}`,
                timeout: 15_000,
                httpAgent: agent,
                httpsAgent: agent,
            }),
        };
        return this.target;
    }
}
