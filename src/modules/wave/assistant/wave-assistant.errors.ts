import { tl } from '../wave-language';
import { LlmError } from './llm/llm.types';

/** Что сказать владельцу, если провайдер не ответил как надо. Подробности провайдера — только в журнал сервера. */
export function llmErrorText(error: unknown, provider: string, model?: string): string {
    if (!(error instanceof LlmError))
        return tl(
            `Could not get an answer from ${provider}. Ask again.`,
            `Не удалось получить ответ от ${provider}. Повторите вопрос.`,
        );
    switch (error.kind) {
        case 'aborted':
            return tl('Stopped.', 'Остановлено.');
        case 'auth':
            return tl(
                `${provider} did not accept the key. Check it in the assistant settings.`,
                `${provider} не принял ключ. Проверьте его в настройках ассистента.`,
            );
        case 'subscription':
            return tl(
                'The ChatGPT subscription limit is used up for now. Pick another model in the chat or wait until the limit resets.',
                'Лимит подписки ChatGPT пока исчерпан. Выберите другую модель в чате или подождите, пока лимит обновится.',
            );
        case 'money':
            return tl(
                `${provider} has no money left or the key limit is reached. Top up the balance.`,
                `У ${provider} кончились деньги или лимит ключа. Пополните счёт.`,
            );
        case 'rate':
            return tl(
                `${provider} asks to slow down: too many requests. Ask again in a minute.`,
                `${provider} просит подождать: слишком много запросов. Повторите через минуту.`,
            );
        case 'overloaded':
        case 'server':
            return tl(
                `${provider} is overloaded or failing right now. Ask again later or pick another model.`,
                `${provider} сейчас перегружен или сбоит. Повторите позже или выберите другую модель.`,
            );
        case 'model':
            return model
                ? tl(
                      `${provider} does not know the model «${model}». Check the name in the assistant settings.`,
                      `${provider} не знает модель «${model}». Проверьте название в настройках ассистента.`,
                  )
                : tl(`${provider} does not know this model.`, `${provider} не знает эту модель.`);
        case 'region':
            return tl(
                `${provider} does not work from the country where the panel server is.`,
                `${provider} не работает из страны, где стоит сервер панели.`,
            );
        case 'timeout':
        case 'network':
            return tl(
                `${provider} did not answer. Ask again.`,
                `${provider} не ответил. Повторите вопрос.`,
            );
        case 'bad_request':
            return tl(
                `${provider} rejected the request: ${short(error.detail)}`,
                `${provider} отклонил запрос: ${short(error.detail)}`,
            );
    }
}

/** Короткая выжимка текста ошибки провайдера: сообщение из JSON или первые 200 знаков. */
function short(detail: string): string {
    try {
        const parsed = JSON.parse(detail) as Record<string, unknown>;
        const error = (parsed.error ?? parsed) as Record<string, unknown>;
        const message = typeof error.message === 'string' ? error.message : null;
        if (message) return message.slice(0, 200);
    } catch {
        // не JSON — берём как есть
    }
    return detail.replace(/\s+/g, ' ').slice(0, 200) || '—';
}
