import axios, { AxiosInstance } from 'axios';
import { ProxyAgent } from 'proxy-agent';

import { Injectable, Logger } from '@nestjs/common';

import { withPremiumEmoji } from '../wave-telegram-emoji';
import { isRichRefusal, toRichHtml } from '../wave-telegram-rich';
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
    /** Чат отказался от расширенного оформления — до этого времени шлём ему обычные сообщения. */
    private richOffUntil = new Map<string, number>();

    /** Слать ли в этот чат расширенным оформлением (настройка «Расширенное оформление», без недавнего отказа). */
    private richFor(chatId: string): boolean {
        return (
            process.env.WAVE_TELEGRAM_RICH === 'true' &&
            (this.richOffUntil.get(chatId) ?? 0) < Date.now()
        );
    }

    private richRefused(chatId: string, error: unknown): boolean {
        if (!axios.isAxiosError(error)) return false;
        const description = String(
            (error.response?.data as { description?: string } | undefined)?.description ?? '',
        );
        if (!isRichRefusal(error.response?.status, description)) return false;
        this.richOffUntil.set(chatId, Date.now() + 60 * 60_000);
        this.logger.warn(
            `Telegram did not accept rich formatting (${description || error.response?.status}) — plain messages to ${chatId} for an hour`,
        );
        return true;
    }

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
        const common: Record<string, unknown> = {
            chat_id: target.chatId,
            disable_notification: !!opts.silent,
        };
        if (target.threadId) common.message_thread_id = target.threadId;
        if (reply) {
            common.reply_parameters = {
                message_id: reply.messageId,
                allow_sending_without_reply: true,
            };
        }
        let rich = false;
        let data: { result?: { message_id?: number } } | undefined;
        if (this.richFor(target.chatId)) {
            try {
                ({ data } = await target.http.post('/sendRichMessage', {
                    ...common,
                    rich_message: { html: toRichHtml(text), skip_entity_detection: true },
                }));
                rich = true;
            } catch (error) {
                if (!this.richRefused(target.chatId, error)) throw error;
            }
        }
        if (!rich) {
            ({ data } = await target.http.post('/sendMessage', {
                ...common,
                text: withPremiumEmoji(text),
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
            }));
        }
        const messageId = data?.result?.message_id;
        if (!messageId) return null;
        return {
            chatId: target.chatId,
            messageId,
            ...(target.threadId ? { threadId: target.threadId } : {}),
            ...(rich ? { rich: true } : {}),
        };
    }

    public async edit(ref: IWaveIncidentTelegram, text: string): Promise<void> {
        const target = this.resolveTarget();
        if (!target || ref.chatId !== target.chatId) return;
        const plain = {
            chat_id: ref.chatId,
            message_id: ref.messageId,
            text: withPremiumEmoji(text),
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
        };
        try {
            // Сообщение в новом виде правим тоже в новом виде; не вышло — обычным текстом.
            if (ref.rich) {
                try {
                    await target.http.post('/editMessageText', {
                        chat_id: ref.chatId,
                        message_id: ref.messageId,
                        rich_message: { html: toRichHtml(text), skip_entity_detection: true },
                    });
                    return;
                } catch (error) {
                    if (!this.richRefused(target.chatId, error)) throw error;
                }
            }
            await target.http.post('/editMessageText', plain);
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
