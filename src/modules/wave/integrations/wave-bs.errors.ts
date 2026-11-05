import { HttpException } from '@nestjs/common';

import { tl } from '../wave-language';
import { asObject } from './wave-bs.logic';

/**
 * Wave: ошибки BS Checker (bsbord.com/v1) по коду из конверта {"error":{"code","message","details"}} — английский
 * message сервис может менять, код — нет. Ошибки адресов («Выход 2: …») берутся из details.errors, если сервис
 * написал их по-русски; «слишком часто» — с паузой из retry_after.
 */

const BS_ERRORS: Record<string, () => string> = {
    unauthenticated: () =>
        tl(
            'The BS Checker key is wrong or revoked. Update it in the connection.',
            'Ключ BS Checker неверный или отозван. Обновите его в подключении.',
        ),
    api_not_available: () =>
        tl('The BS Checker key has no API access.', 'У ключа BS Checker нет доступа к API.'),
    tier_too_low: () =>
        tl(
            'The BS Checker API is available from the Bronze tier.',
            'API BS Checker доступен с тарифа Bronze.',
        ),
    subscription_required: () =>
        tl(
            'BS Checker asks to subscribe to its channel.',
            'BS Checker просит подписаться на его канал.',
        ),
    scope_required: () =>
        tl(
            'The key needs the «Can change rental point addresses» permission — create a key with this box ticked in the BS Checker account and update it in the connection.',
            'Ключу нужно право «Может менять адреса точек аренды» — создайте ключ с этой галочкой в кабинете BS Checker и обновите его в подключении.',
        ),
    insufficient_credits: () =>
        tl(
            'Not enough credits on the BS Checker balance.',
            'Не хватает кредитов на балансе BS Checker.',
        ),
    unknown_operator: () =>
        tl(
            'The list of points is outdated. Refresh the page and choose the points again.',
            'Список точек устарел. Обновите страницу и выберите точки заново.',
        ),
    invalid_request: () =>
        tl(
            'BS Checker did not accept the request. Check the entered data.',
            'BS Checker не принял запрос. Проверьте введённые данные.',
        ),
    request_denied: () => tl('BS Checker refused the check.', 'BS Checker отказал в проверке.'),
    no_probes: () => tl('Choose TCP or ICMP.', 'Выберите TCP или ICMP.'),
    no_dpi_on: () =>
        tl(
            'The chosen points are now in another whitelist mode. Refresh the list and choose the points again.',
            'Выбранные точки сейчас в другом режиме белого списка. Обновите список и выберите точки заново.',
        ),
    too_many_targets: () =>
        tl('Too many targets at once — 10 at most.', 'Слишком много целей за раз — не больше 10.'),
    blocked_target: () =>
        tl(
            'BS Checker does not check this address: it is in its block list.',
            'BS Checker не проверяет этот адрес: он в его блок-листе.',
        ),
    idempotency_key_required: () =>
        tl(
            'BS Checker did not accept a run without a request number. Count the price again.',
            'BS Checker не принял запуск без номера запроса. Рассчитайте стоимость заново.',
        ),
    idempotency_key_reused: () =>
        tl(
            'This run already happened with other data. Count the price again.',
            'Этот запуск уже был с другими данными. Рассчитайте стоимость заново.',
        ),
    request_in_progress: () =>
        tl(
            'The check is still running. Wait and get the result with the same button — there will be no second charge.',
            'Проверка ещё идёт. Подождите и получите результат той же кнопкой — второго списания не будет.',
        ),
    rate_limited: () =>
        tl(
            'Too often: BS Checker accepts at most one request a second.',
            'Слишком часто: BS Checker принимает не чаще раза в секунду.',
        ),
    daily_limit: () =>
        tl(
            'The limit of changes for today is used up — at most 48 a day per point.',
            'Лимит изменений на сегодня исчерпан — не больше 48 в сутки на точку.',
        ),
    slow_down: () =>
        tl('Too often — wait a few seconds.', 'Слишком часто — подождите несколько секунд.'),
    busy: () =>
        tl(
            'The point is busy with another action. Try again in a minute.',
            'Точка сейчас занята другим действием. Повторите через минуту.',
        ),
    too_many_active: () =>
        tl(
            'Other checks of the account are running. Try again in a minute.',
            'Уже идут другие проверки аккаунта. Повторите через минуту.',
        ),
    scan_in_progress: () =>
        tl(
            'A subnet scan of the account is running. Try again after it.',
            'У аккаунта уже идёт скан подсети. Повторите после него.',
        ),
    test_in_progress: () =>
        tl(
            'A connection test of the account is running. Try again after it.',
            'У аккаунта уже идёт тест подключения. Повторите после него.',
        ),
    maintenance: () =>
        tl(
            'BS Checker is under maintenance. Try again later.',
            'BS Checker на обслуживании. Повторите позже.',
        ),
    bot_not_ready: () =>
        tl(
            'BS Checker is starting. Try again in a minute.',
            'BS Checker запускается. Повторите через минуту.',
        ),
    worker_unavailable: () =>
        tl(
            'There are no suitable check points now. Try again later.',
            'Сейчас нет подходящих точек проверки. Повторите позже.',
        ),
    scanner_unavailable: () =>
        tl(
            'The check is temporarily unavailable. Try again later.',
            'Проверка временно недоступна. Повторите позже.',
        ),
    lte_unavailable: () =>
        tl(
            'The operator channels dropped during the check. Try again later.',
            'Каналы операторов отвалились по ходу проверки. Повторите позже.',
        ),
    no_alive_modems: () =>
        tl(
            'There are no live check points now. Try again later.',
            'Сейчас нет живых точек проверки. Повторите позже.',
        ),
    internal_error: () => tl('An internal BS Checker error.', 'Внутренняя ошибка BS Checker.'),
    // Аренда точек входа (/v1/rentals)
    rental_not_found: () => tl('The rental point was not found.', 'Точка аренды не найдена.'),
    no_access: () =>
        tl('Access to this point is closed for the key.', 'Доступ к этой точке для ключа закрыт.'),
    rental_expired: () => tl('The rental has expired.', 'Срок аренды истёк.'),
    targets_check_timeout: () =>
        tl(
            'BS Checker did not manage to check the addresses in 35 seconds — nothing is changed. Try again.',
            'BS Checker не успел проверить адреса за 35 секунд — ничего не изменено. Повторите.',
        ),
    node_offline: () =>
        tl(
            'The point server is offline now — the change is not applied.',
            'Сервер точки сейчас не на связи — изменение не применено.',
        ),
    not_active: () => tl('The point is not active.', 'Точка не активна.'),
    not_supported: () =>
        tl(
            'This point does not support such a change.',
            'Эта точка такое изменение не поддерживает.',
        ),
    forbidden_network: () =>
        tl(
            'This address cannot be an exit: a forbidden network.',
            'Этот адрес нельзя указать выходом: запрещённая сеть.',
        ),
    self_target: () => tl('A point cannot lead to itself.', 'Нельзя направить точку саму на себя.'),
    blocklist: () =>
        tl('The address is in the BS Checker block list.', 'Адрес в блок-листе BS Checker.'),
    resolve_failed: () =>
        tl(
            'The exit domain could not be resolved to an IP.',
            'Домен выхода не удалось разрешить в IP.',
        ),
    bad_port: () => tl('An invalid exit port.', 'Недопустимый порт выхода.'),
    invalid_targets: () => tl('The exit addresses are not accepted.', 'Адреса выходов не приняты.'),
    rent_unavailable: () =>
        tl(
            'Rental is temporarily unavailable. Try again later.',
            'Аренда временно недоступна. Повторите позже.',
        ),
    // Точки входа WebSocket (/v1/ws)
    ws_not_found: () => tl('The WebSocket point was not found.', 'Точка WebSocket не найдена.'),
    invalid_exits: () => tl('The point servers are not accepted.', 'Серверы точки не приняты.'),
    too_many_exits: () =>
        tl('Too many servers — 16 at most.', 'Слишком много серверов — не больше 16.'),
    ssh_port: () =>
        tl('Port 22 cannot be a point server.', 'Порт 22 нельзя указать сервером точки.'),
    bad_weight: () => tl('The server weight is from 1 to 100.', 'Вес сервера — от 1 до 100.'),
    bad_max_connections: () =>
        tl('The connection limit is from 1 to 100,000.', 'Лимит подключений — от 1 до 100 000.'),
    no_primary: () =>
        tl(
            'At least one enabled main server is needed.',
            'Нужен хотя бы один включённый основной сервер.',
        ),
    last_exit: () =>
        tl(
            'The last server of the point cannot be removed.',
            'Нельзя убрать последний сервер точки.',
        ),
    backup_sticky: () =>
        tl(
            'When clients stick to a server, backups are not used — remove them or choose distribution by weight.',
            'При закреплении клиентов за сервером запасные не используются — уберите их или выберите распределение по весу.',
        ),
    dup_exit: () => tl('Servers must not repeat.', 'Серверы не должны повторяться.'),
    bad_balancing: () => tl('An unknown distribution method.', 'Неизвестный способ распределения.'),
    bad_health_check: () =>
        tl('An unknown server check mode.', 'Неизвестный режим проверки серверов.'),
    admin_paused: () =>
        tl(
            'The point is paused by BS Checker support.',
            'Точка приостановлена поддержкой BS Checker.',
        ),
    not_ready: () =>
        tl(
            'The point settings are not ready yet — wait a few minutes.',
            'Настройки точки ещё не готовы — подождите несколько минут.',
        ),
    ws_released: () => tl('The point is released.', 'Точка освобождена.'),
    gone: () => tl('The point is deleted.', 'Точка удалена.'),
    // Свои: сеть и разбор ответа
    connection_lost: () =>
        tl(
            'BS Checker did not answer: the connection dropped.',
            'BS Checker не ответил: связь оборвалась.',
        ),
    invalid_response: () =>
        tl(
            'BS Checker sent an answer the panel did not understand.',
            'BS Checker прислал ответ, который панель не поняла.',
        ),
};

/** Коды, после которых повтор имеет смысл только через паузу (429 у панели — «подождите»). */
const RATE_CODES = new Set(['rate_limited', 'slow_down', 'daily_limit']);

/** Текст ошибки для владельца; незнакомый код — по HTTP-статусу, без английских слов сервиса. */
export function bsErrorText(code: string, details: unknown = null, status = 0): string {
    const d = asObject(details);
    const known = BS_ERRORS[code];
    const base = known
        ? known()
        : status === 401
          ? BS_ERRORS.unauthenticated()
          : status === 402
            ? BS_ERRORS.insufficient_credits()
            : status === 403
              ? tl(
                    'BS Checker refused access. Check the key in the connection.',
                    'BS Checker отклонил доступ. Проверьте ключ в подключении.',
                )
              : status === 429
                ? BS_ERRORS.rate_limited()
                : status >= 500
                  ? tl(
                        'BS Checker is temporarily down. Try again later.',
                        'BS Checker временно не работает. Повторите позже.',
                    )
                  : tl(
                        `BS Checker did not complete the request (response code ${status || 'none'}).`,
                        `BS Checker не выполнил запрос (код ответа ${status || 'нет'}).`,
                    );
    const wait = Number(d.retry_after);
    const pause =
        Number.isFinite(wait) &&
        wait > 0 &&
        /часто|занята|идут|Повторите|often|busy|running|again/i.test(base)
            ? tl(` Wait ${Math.ceil(wait)} s.`, ` Подождите ${Math.ceil(wait)} с.`)
            : '';
    // Ошибки адресов — по номеру выхода, если сервис написал их по-русски (английские отбрасываем).
    const rows = Array.isArray(d.errors)
        ? d.errors
              .map(asObject)
              .filter((row) => typeof row.message === 'string' && /[А-Яа-яЁё]/.test(row.message))
              .map((row) => {
                  // Номер — только настоящее целое: null, '' и false иначе превратились бы в «Выход 1».
                  const index =
                      typeof row.index === 'number' && Number.isInteger(row.index)
                          ? row.index
                          : null;
                  const label =
                      code === 'invalid_exits' ? tl('Server', 'Сервер') : tl('Exit', 'Выход');
                  return `${index === null ? '' : `${label} ${index + 1}: `}${String(row.message)}`;
              })
        : [];
    return [base + pause, ...rows].join(' ');
}

/**
 * Ошибка BS Checker. uncertain — итог неизвестен (платный или меняющий запрос ушёл, ответа нет или он ещё идёт):
 * повторять только тем же ключом повтора. Иначе отказ окончательный и текст — что сказать владельцу. Как
 * исключение HTTP: «слишком часто» — 429, отказ сервиса по сути запроса — 400, остальное — 502.
 */
export class WaveBsError extends HttpException {
    constructor(
        public readonly code: string,
        public readonly uncertain: boolean,
        public readonly providerStatus = 0,
        public readonly details: unknown = null,
    ) {
        super(
            bsErrorText(code, details, providerStatus),
            RATE_CODES.has(code) || providerStatus === 429
                ? 429
                : providerStatus >= 400 && providerStatus < 500
                  ? 400
                  : 502,
        );
    }

    public get text(): string {
        return this.message;
    }
}
