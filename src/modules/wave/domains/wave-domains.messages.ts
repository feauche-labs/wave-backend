import { esc } from '../monitor/wave-monitor.messages';
import { tl, waveLanguage } from '../wave-language';
import {
    IWaveCertCheck,
    TWaveCertProblem,
    TWaveCheckKind,
    TWaveNotice,
} from './wave-domains.logic';

/**
 * Wave: сообщения раздела «Домены» в Telegram — имя домена и что случилось одной строкой, ниже — подробности.
 * Даты — в поясе панели.
 */

const ru = () => waveLanguage() === 'ru';

function plural(n: number, one: string, few: string, many: string): string {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
}

export function daysText(days: number): string {
    if (days < 1) return tl('less than a day', 'меньше суток');
    return ru()
        ? `${days} ${plural(days, 'день', 'дня', 'дней')}`
        : `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** «через 9 дней», а при остатке меньше суток — «в ближайшие сутки». */
const inDays = (days: number) =>
    days < 1
        ? tl('within a day', 'в ближайшие сутки')
        : tl(`in ${daysText(days)}`, `через ${daysText(days)}`);

export function dateIn(iso: string, timeZone: string): string {
    const date = new Date(iso);
    try {
        return new Intl.DateTimeFormat(ru() ? 'ru-RU' : 'en-GB', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone,
        })
            .format(date)
            .replace(' г.', '');
    } catch {
        return iso.slice(0, 10);
    }
}

/** Беда словами — для Telegram (страница пишет так же). */
export function problemText(
    problem: TWaveCertProblem,
    check: IWaveCertCheck,
    port: number,
): string {
    switch (problem) {
        case 'dns':
            return tl('The name is not found in DNS.', 'Имя не найдено в DNS.');
        case 'refused':
            return tl(`Port ${port} is closed.`, `Порт ${port} закрыт.`);
        case 'timeout':
            return tl(
                'The server did not answer in 10 seconds.',
                'Сервер не ответил за 10 секунд.',
            );
        case 'tls':
            return tl(
                'A secure connection could not be established.',
                'Не удалось установить защищённое соединение.',
            );
        case 'mismatch':
            return tl(
                `The certificate is for another name: ${check.cert?.names.slice(0, 3).join(', ') ?? '—'}.`,
                `Сертификат не от этого домена — выдан для ${check.cert?.names.slice(0, 3).join(', ') ?? '—'}.`,
            );
        case 'chain':
            return tl(
                'The server does not send the intermediate certificate — some apps will not connect.',
                'Сервер не отдаёт промежуточный сертификат — часть приложений не подключится.',
            );
        case 'untrusted':
            return check.cert?.selfSigned
                ? tl(
                      'The certificate is self-signed — browsers do not trust it.',
                      'Сертификат самоподписанный — браузеры ему не доверяют.',
                  )
                : tl(
                      'Browsers do not trust the certificate.',
                      'Браузеры не доверяют этому сертификату.',
                  );
        case 'expired':
            return tl('The certificate has expired.', 'Сертификат истёк.');
        default:
            return tl('The check failed.', 'Проверка не удалась.');
    }
}

/** Заголовок беды: «не открылся», «чужой сертификат» … */
function problemHead(problem: TWaveCertProblem): string {
    switch (problem) {
        case 'mismatch':
            return tl('certificate for another name', 'чужой сертификат');
        case 'chain':
            return tl('no intermediate certificate', 'нет промежуточного сертификата');
        case 'untrusted':
            return tl('certificate is not trusted', 'сертификату не доверяют');
        case 'expired':
            return tl('certificate has expired', 'сертификат истёк');
        default:
            return tl('does not open', 'не открылся');
    }
}

const title = (name: string, port: number) =>
    `<b>${esc(port === 443 ? name : `${name}:${port}`)}</b>`;

/** Сообщение о сертификате: видят посетители или на сервере. */
export function certNoticeMessage(m: {
    check: IWaveCertCheck;
    kind: TWaveCheckKind;
    name: string;
    notice: TWaveNotice;
    port: number;
    timeZone: string;
}): string {
    const where =
        m.kind === 'server'
            ? tl(
                  ` on the server ${m.check.address ?? ''}`.trimEnd(),
                  ` на сервере ${m.check.address ?? ''}`.trimEnd(),
              )
            : '';
    const end = m.check.cert ? dateIn(m.check.cert.notAfter, m.timeZone) : '—';
    const issuer = m.check.cert?.issuer ?? '—';
    switch (m.notice.kind) {
        case 'days': {
            const lines = [
                `🟠 ${title(m.name, m.port)} — ${esc(tl(`certificate${where} expires ${inDays(m.notice.days)}`, `сертификат${where} истекает ${inDays(m.notice.days)}`))}`,
                esc(tl(`Until ${end} · ${issuer}.`, `До ${end} · ${issuer}.`)),
            ];
            // Бесплатные 90-дневные обновляются сами задолго до конца — раз дошло до порога, продление сломалось.
            if (/let's encrypt|zerossl|google trust/i.test(issuer))
                lines.push(
                    esc(
                        tl(
                            'Such a certificate usually renews itself 30 days before the end — renewal seems broken.',
                            'Такой сертификат обычно обновляется сам за 30 дней до конца — похоже, продление сломалось.',
                        ),
                    ),
                );
            return lines.join('\n');
        }
        case 'expired':
            return [
                `🔴 ${title(m.name, m.port)} — ${esc(tl(`certificate${where} has expired`, `сертификат${where} истёк`))}`,
                esc(tl(`It ended on ${end}.`, `Закончился ${end}.`)),
            ].join('\n');
        case 'problem':
            return [
                `🔴 ${title(m.name, m.port)} — ${esc(problemHead(m.notice.problem))}${esc(where)}`,
                esc(problemText(m.notice.problem, m.check, m.port)),
            ].join('\n');
        case 'recovered':
            return [
                `🟢 ${title(m.name, m.port)} — ${esc(tl('fine again', 'снова в порядке'))}`,
                esc(tl(`Certificate${where} until ${end}.`, `Сертификат${where} до ${end}.`)),
            ].join('\n');
        case 'renewed':
            return [
                `🟢 ${title(m.name, m.port)} — ${esc(tl(`certificate${where} renewed`, `сертификат${where} обновлён`))}`,
                esc(tl(`Now until ${end} · ${issuer}.`, `Теперь до ${end} · ${issuer}.`)),
            ].join('\n');
    }
}

/** Сообщение о сроке самого домена. */
export function zoneNoticeMessage(m: {
    expiresAt: string;
    notice: TWaveNotice;
    registrar: null | string;
    timeZone: string;
    zone: string;
}): string {
    const end = dateIn(m.expiresAt, m.timeZone);
    const registrar = m.registrar
        ? tl(` Registrar: ${m.registrar}.`, ` Регистратор: ${m.registrar}.`)
        : '';
    switch (m.notice.kind) {
        case 'days':
            return [
                `🟠 ${title(m.zone, 443)} — ${esc(tl('time to renew the domain', 'домен пора продлить'))}`,
                esc(
                    tl(
                        `Paid until ${end} — ${daysText(m.notice.days)} left.${registrar}`,
                        `Оплачен до ${end} — осталось ${daysText(m.notice.days)}.${registrar}`,
                    ),
                ),
            ].join('\n');
        case 'expired':
            return [
                `🔴 ${title(m.zone, 443)} — ${esc(tl('the domain term has ended', 'срок домена закончился'))}`,
                esc(
                    tl(
                        `It ended on ${end}. Renew it with the registrar before the domain is released.${registrar}`,
                        `Закончился ${end}. Продлите у регистратора, пока домен не освободился.${registrar}`,
                    ),
                ),
            ].join('\n');
        default:
            return [
                `🟢 ${title(m.zone, 443)} — ${esc(tl('the domain is renewed', 'домен продлён'))}`,
                esc(tl(`Now paid until ${end}.`, `Теперь оплачен до ${end}.`)),
            ].join('\n');
    }
}
