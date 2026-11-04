import { tl } from '../wave-language';
import { TWaveDnsProvider } from './wave-dns.logic';

/** Wave: сообщения в Telegram о заменах DNS-записей — раздел «Интеграции» в настройках уведомлений. */

const esc = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const PROVIDER: Record<TWaveDnsProvider, string> = { cloudflare: 'Cloudflare', regru: 'REG.RU' };

/** Запись обновлена: сама (адрес ноды сменился) или вручную в панели. */
export function dnsChangedMessage(data: {
    custom: boolean;
    domain: string;
    from: string;
    nodeName: null | string;
    provider: TWaveDnsProvider;
    source: 'auto' | 'manual';
    to: string;
    user: null | string;
}): string {
    const title =
        data.source === 'auto'
            ? tl('DNS record updated automatically', 'DNS-запись обновлена сама')
            : data.custom
              ? tl('DNS record: own address set', 'DNS-запись: поставлен свой адрес')
              : tl('DNS record changed manually', 'DNS-запись изменена вручную');
    const why =
        data.source === 'auto'
            ? tl(
                  `The address of node ${data.nodeName ?? '—'} has changed`,
                  `Сменился адрес ноды ${data.nodeName ?? '—'}`,
              )
            : data.user
              ? tl(`By ${data.user}`, `Кто: ${data.user}`)
              : null;
    return [
        `🌐 <b>${esc(title)}</b>`,
        `<b>${esc(data.domain)}</b> · ${PROVIDER[data.provider]}`,
        `<code>${esc(data.from)}</code> → <code>${esc(data.to)}</code>`,
        ...(why ? ['', `<i>${esc(why)}</i>`] : []),
    ].join('\n');
}

/** Автозамена не вышла — панель повторит через минуту. */
export function dnsFailedMessage(data: {
    domain: string;
    from: string;
    nodeName: null | string;
    provider: TWaveDnsProvider;
    to: string;
    why: string;
}): string {
    return [
        `⚠️ <b>${esc(tl('DNS record is not updated', 'DNS-запись не обновлена'))}</b>`,
        `<b>${esc(data.domain)}</b> · ${PROVIDER[data.provider]}${data.nodeName ? ` · ${esc(data.nodeName)}` : ''}`,
        `<code>${esc(data.from)}</code> → <code>${esc(data.to)}</code>`,
        '',
        esc(data.why),
        `<i>${esc(
            tl(
                'The panel will try again in a minute; the record can be changed manually in Integrations → DNS.',
                'Панель повторит через минуту; запись можно заменить вручную в «Интеграции» → DNS.',
            ),
        )}</i>`,
    ].join('\n');
}
