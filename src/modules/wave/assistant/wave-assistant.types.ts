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

/** Строка, которую ассистент дописал в «О вашей панели» (uuid — этой статьи). */
export interface IAssistantRemembered {
    uuid: string;
    text: string;
}

/** Что ассистент записал в базу знаний: статью (новую или дополненную) или слова в словарь. */
export type IAssistantKnowledgeWrite =
    | { kind: 'article'; uuid: string; title: string; updated: boolean }
    | { kind: 'terms'; words: string[] };

export interface IAssistantContext {
    kind: 'event' | 'node';
    id: string;
    /** «Нода: Германия-1», «Событие: Падение онлайна · Германия-1». */
    label: string;
}

/** Ход ответа по порядку: что модель сказала по пути и что посмотрела в панели. */
export interface IAssistantTrailItem {
    kind: 'look' | 'say';
    text: string;
    /** Открытая страница в интернете — ссылкой. */
    url?: string;
}

export interface IAssistantMessageExtra {
    context?: IAssistantContext | null;
    /** Ход ответа по порядку (с 09.11.2026); у прежних ответов — только interim и looked. */
    trail?: IAssistantTrailItem[];
    /** Реплики модели по ходу работы («Смотрю ноды…») — до итогового ответа. */
    interim?: string[];
    /** Что ассистент посмотрел в панели — по-человечески. */
    looked?: string[];
    advice?: IAssistantAdvice[];
    remembered?: IAssistantRemembered[];
    /** Что записал в базу знаний (с 09.11.2026). */
    knowledge?: IAssistantKnowledgeWrite[];
    /** Ссылки со страниц, открытых в этом ответе: по ним можно идти и в следующих вопросах беседы. */
    web?: { links: string[] };
    model?: (IAssistantModelRef & { label: string; via: string }) | null;
    usage?: ILlmUsage | null;
    /** Стоимость ответа; estimate — посчитана по цене модели, а не сообщена провайдером. */
    cost?: { amount: number; currency: 'RUB' | 'USD'; estimate: boolean } | null;
    /** Точную стоимость провайдер ещё считает (zveno) — панель перечитает беседу чуть позже. */
    costPending?: boolean;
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
    | { type: 'knowledge'; knowledge: IAssistantKnowledgeWrite }
    | { type: 'done'; message: IAssistantMessageView }
    | { type: 'error'; message: string; saved: IAssistantMessageView | null };
