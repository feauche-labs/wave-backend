import { HttpException } from '@nestjs/common';

import { tl } from '../wave-language';
import { bsErrorText } from './wave-bs.errors';
import { TWaveIntegration } from './wave-integrations.types';

/**
 * Wave: ошибки внешних сервисов словами панели. У DPI Checker — по коду (`code` в теле ответа: английский текст
 * сервис может менять, код — нет), у остальных — по статусу ответа.
 */

const DPI_ERRORS: Record<string, () => string> = {
    invalid_request: () =>
        tl(
            'DPI Checker did not accept the request. Check the entered data.',
            'DPI Checker не принял запрос. Проверьте введённые данные.',
        ),
    invalid_location: () =>
        tl(
            'DPI Checker does not support this country of checks.',
            'Такая страна проверки DPI Checker не поддерживается.',
        ),
    invalid_pops: () =>
        tl(
            'Some DPI Checker points are unavailable now. Refresh the page and choose the points again.',
            'Часть точек DPI Checker сейчас недоступна. Обновите страницу и выберите точки заново.',
        ),
    too_many_resources: () =>
        tl(
            'Too many addresses at once — 50 at most.',
            'Слишком много адресов за раз — не больше 50.',
        ),
    private_target: () =>
        tl(
            'DPI Checker does not check local and private addresses.',
            'Локальные и частные адреса DPI Checker не проверяет.',
        ),
    blacklisted: () =>
        tl(
            'DPI Checker does not check this address: it is in the service blacklist.',
            'DPI Checker не проверяет этот адрес: он в чёрном списке сервиса.',
        ),
    missing_api_key: () =>
        tl(
            'The DPI Checker key is not set. Connect it again.',
            'Ключ DPI Checker не задан. Подключите его заново.',
        ),
    invalid_api_key: () =>
        tl(
            'The DPI Checker key is wrong or disabled. Update it in the connection.',
            'Ключ DPI Checker неверный или отключён. Обновите его в подключении.',
        ),
    insufficient_balance: () =>
        tl(
            'Not enough money on the DPI Checker balance. Top it up and try again.',
            'Недостаточно средств на балансе DPI Checker. Пополните баланс и повторите.',
        ),
    account_banned: () =>
        tl(
            'The DPI Checker account is blocked by the service.',
            'Аккаунт DPI Checker заблокирован сервисом.',
        ),
    api_not_unlocked: () =>
        tl(
            'DPI Checker opens the API after a top-up of 1 dollar or more.',
            'Доступ к API DPI Checker откроется после пополнения баланса от 1 доллара.',
        ),
    ip_not_allowed: () =>
        tl(
            'The DPI Checker key is limited by addresses, and the panel server address is not on the list.',
            'Ключ DPI Checker ограничен по адресам, адреса сервера панели в списке нет.',
        ),
    not_found: () =>
        tl(
            'The check is not found or belongs to another DPI Checker account.',
            'Проверка не найдена или принадлежит другому аккаунту DPI Checker.',
        ),
    idempotency_conflict: () =>
        tl(
            'This launch already happened with other data. Refresh the page.',
            'Этот запуск уже был с другими данными. Обновите страницу.',
        ),
    idempotency_in_flight: () =>
        tl(
            'The launch is still being processed. Wait a few seconds.',
            'Запуск ещё обрабатывается. Подождите несколько секунд.',
        ),
    not_cancellable: () =>
        tl(
            'Only a check that has not started yet can be cancelled.',
            'Отменить можно только ещё не начатую проверку.',
        ),
    rate_limited: () =>
        tl(
            'Too many requests to DPI Checker — 120 per minute at most.',
            'Слишком много запросов к DPI Checker — не больше 120 в минуту.',
        ),
    quota_exceeded: () =>
        tl(
            'Free checks for today are over — try tomorrow.',
            'Бесплатные проверки на сегодня закончились — попробуйте завтра.',
        ),
    internal: () =>
        tl(
            'DPI Checker is temporarily down. Try later.',
            'DPI Checker временно не работает. Повторите позже.',
        ),
    maintenance: () =>
        tl(
            'DPI Checker is under maintenance. Try later.',
            'DPI Checker на обслуживании. Повторите позже.',
        ),
    bot_unavailable: () =>
        tl(
            'DPI Checker is temporarily down. Try later.',
            'DPI Checker временно не работает. Повторите позже.',
        ),
};

/** Коды Cloudflare про ключ: неверный формат, неверный токен, нет доступа. */
const CLOUDFLARE_AUTH_CODES = new Set(['6003', '6111', '9106', '9109', '10000', '10001']);

const NAME: Record<TWaveIntegration, string> = {
    dpi: 'DPI Checker',
    bschecker: 'BS Checker',
    cloudflare: 'Cloudflare',
    regru: 'REG.RU',
};

/** Текст ошибки сервиса: у DPI Checker — по коду, у остальных — по статусу ответа. */
export function providerErrorText(
    provider: TWaveIntegration | undefined,
    status: number,
    code: null | string,
    retryAfter: null | number,
): string {
    const wait = retryAfter
        ? tl(
              ` Try again in ${Math.ceil(retryAfter)} s.`,
              ` Повторите через ${Math.ceil(retryAfter)} с.`,
          )
        : '';
    if (provider === 'dpi') {
        const known = code ? DPI_ERRORS[code] : undefined;
        if (known) return code === 'rate_limited' ? known() + wait : known();
        if (status === 401) return DPI_ERRORS.invalid_api_key();
        if (status === 402) return DPI_ERRORS.insufficient_balance();
        if (status === 403)
            return tl(
                'DPI Checker refused access. Check the key in the connection.',
                'DPI Checker отклонил доступ. Проверьте ключ в подключении.',
            );
        if (status === 429) return DPI_ERRORS.rate_limited() + wait;
        if (status >= 500) return DPI_ERRORS.internal();
        return tl(
            `DPI Checker did not complete the request (response code ${status}).`,
            `DPI Checker не выполнил запрос (код ответа ${status}).`,
        );
    }
    // BS Checker присылает код в конверте {"error":{"code"}} — свои тексты по коду (неверный ключ, нет доступа к API).
    if (provider === 'bschecker')
        return bsErrorText(code ?? '', retryAfter ? { retry_after: retryAfter } : null, status);
    const name = provider ? NAME[provider] : tl('The service', 'Сервис');
    // Cloudflare на неверный или не тот ключ отвечает 400 с кодом в errors[] — это тоже «не принял токен».
    if (provider === 'cloudflare' && code && CLOUDFLARE_AUTH_CODES.has(code))
        return tl(
            'Cloudflare did not accept the token. An API token is needed (the Global API Key will not do) with Zone Read, DNS Read and, for changes, DNS Edit.',
            'Cloudflare не принял токен. Нужен именно API-токен (глобальный ключ не подойдёт) с правами Zone Read, DNS Read, а для замены — DNS Edit.',
        );
    if (status === 401 || status === 403) {
        if (provider === 'cloudflare')
            return tl(
                'Cloudflare refused access. Check the API token and its permissions: Zone Read for the zone list, DNS Read for records, DNS Edit for changes.',
                'Cloudflare отклонил доступ. Проверьте API-токен и его права: Zone Read для списка зон, DNS Read для записей, DNS Edit для изменения.',
            );
        return tl(
            `${name} refused access. Check the key in the connection.`,
            `${name} отклонил доступ. Проверьте ключ в подключении.`,
        );
    }
    if (status === 429)
        return (
            tl(`${name}: too many requests.`, `${name}: слишком много запросов.`) +
            (wait || tl(' Try later.', ' Повторите позже.'))
        );
    if (status >= 500)
        return tl(
            `${name} is temporarily down. Try later.`,
            `${name} временно не работает. Повторите позже.`,
        );
    return tl(
        `${name} did not complete the request (response code ${status}).`,
        `${name} не выполнил запрос (код ответа ${status}).`,
    );
}

/** Ошибка внешнего сервиса: текст для окна, код сервиса — для фоновых задач (нет денег, неверный ключ…). */
export class WaveProviderError extends HttpException {
    constructor(
        message: string,
        public readonly providerStatus: null | number,
        public readonly providerCode: null | string = null,
    ) {
        super(message, providerStatus === 429 ? 429 : 502);
    }
}

/** Сервис не ответил, ответил не JSON или чем-то неожиданным. */
export const unreachableText = (provider: TWaveIntegration) =>
    tl(
        `${NAME[provider]} did not answer or answered in an unexpected way. Check that the service works and try again.`,
        `${NAME[provider]} не ответил или ответил неожиданно. Проверьте, что сервис работает, и повторите.`,
    );

export const integrationName = (provider: TWaveIntegration) => NAME[provider];
