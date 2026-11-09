import { ILlmUsage } from './llm/llm.types';
import { IAssistantModelRef } from './wave-assistant.providers';

/** Проверки, которые ассистент советует карточкой (запускает владелец). */
export type TAssistantCheck = 'bs' | 'dpi' | 'tcp';

export interface IAssistantAdvice {
    check: TAssistantCheck;
    nodeUuid: string;
    /** Имя и адрес на момент совета: нода могла пропасть, а карточка должна читаться. */
    nodeName: string;
    address: null | string;
    /** Зачем — одной фразой. */
    reason: string;
}

export interface IAssistantRemembered {
    uuid: string;
    text: string;
}

export interface IAssistantContext {
    kind: 'event' | 'node';
    id: string;
    /** «Нода: Германия-1», «Событие: Падение онлайна · Германия-1». */
    label: string;
}

export interface IAssistantMessageExtra {
    context?: IAssistantContext | null;
    /** Реплики модели по ходу работы («Смотрю ноды…») — до итогового ответа. */
    interim?: string[];
    /** Что ассистент посмотрел в панели — по-человечески. */
    looked?: string[];
    advice?: IAssistantAdvice[];
    remembered?: IAssistantRemembered[];
    model?: (IAssistantModelRef & { label: string; via: string }) | null;
    usage?: ILlmUsage | null;
    /** Стоимость ответа; estimate — посчитана по цене модели, а не сообщена провайдером. */
    cost?: { amount: number; currency: 'RUB' | 'USD'; estimate: boolean } | null;
    seconds?: number;
    /** Ответ не получился — что сказать владельцу. */
    error?: null | string;
    /** Владелец остановил ответ. */
    stopped?: boolean;
}

export interface IAssistantMessageView {
    uuid: string;
    role: 'assistant' | 'user';
    content: string;
    createdAt: string;
    extra: IAssistantMessageExtra;
}

export interface IAssistantConversationView {
    uuid: string;
    title: string;
    model: IAssistantModelRef | null;
    createdAt: string;
    updatedAt: string;
    /** Идёт ответ — его id (дочитать потоком). */
    running: null | string;
}

/** События хода ответа — в браузер потоком. */
export type TAssistantTurnEvent =
    | {
          type: 'start';
          turnId: string;
          conversation: IAssistantConversationView;
          user: IAssistantMessageView;
          model: (IAssistantModelRef & { label: string; via: string }) | null;
      }
    | { type: 'step'; label: string }
    | { type: 'text'; delta: string }
    | { type: 'interim' }
    | { type: 'advice'; advice: IAssistantAdvice }
    | { type: 'remembered'; remembered: IAssistantRemembered }
    | { type: 'done'; message: IAssistantMessageView }
    | { type: 'error'; message: string; saved: IAssistantMessageView | null };
