import { esc } from '../monitor/wave-monitor.messages';
import { tl, waveLanguage } from '../wave-language';
import {
    billingDueInWords,
    billingPeriodLabel,
    formatMoney,
    formatRub,
    TWaveBillingCurrency,
    TWaveBillingKind,
    TWaveBillingPeriodUnit,
} from './wave-billing.logic';

export interface IWaveBillingMessage {
    amountMinor: number;
    /** Рубли по сегодняшнему курсу для $ и €. */
    amountRubMinor: null | number;
    currency: TWaveBillingCurrency;
    domain: null | string;
    kind: TWaveBillingKind;
    note: null | string;
    now: Date;
    nodes: { down: boolean; name: string }[];
    paidUntil: Date;
    periodCount: number;
    periodUnit: TWaveBillingPeriodUnit;
    provider: null | string;
    state: 'overdue' | 'soon';
    timeZone: string;
    title: string;
}

const ru = () => waveLanguage() === 'ru';

function when(at: Date, timeZone: string): string {
    try {
        return new Intl.DateTimeFormat(ru() ? 'ru-RU' : 'en-GB', {
            timeZone,
            day: 'numeric',
            month: 'long',
            hour: '2-digit',
            minute: '2-digit',
        })
            .format(at)
            .replace(' в ', ', ');
    } catch {
        return at.toISOString().slice(0, 16).replace('T', ' ');
    }
}

/** «UTC+6» — чтобы срок не путали с местным временем читателя. */
function zoneLabel(at: Date, timeZone: string): string {
    try {
        const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' })
            .formatToParts(at)
            .find((part) => part.type === 'timeZoneName')?.value;
        return (name ?? 'UTC').replace('GMT', 'UTC');
    } catch {
        return 'UTC';
    }
}

/**
 * Wave: напоминание об оплате в Telegram — как в nodeservice: крупно что и сколько, дальше срок и период,
 * где развёрнуто. Если нода из этой оплаты сейчас не на связи — отдельная строка: возможно, дело в неоплате.
 */
export function billingMessage(m: IWaveBillingMessage): string {
    const due = billingDueInWords(m.paidUntil, m.now);
    const head =
        m.state === 'overdue'
            ? `🔴 <b>${esc(tl('Payment overdue', 'Оплата просрочена'))} ${esc(due.replace(/^(просрочено|overdue) /, ''))}</b>`
            : `💳 <b>${esc(tl('Payment soon', 'Скоро оплата'))} — ${esc(due)}</b>`;
    const who = m.provider
        ? `<b>${esc(m.provider)}</b> · ${esc(m.title)}`
        : `<b>${esc(m.title)}</b>`;
    const money = `💰 <b>${esc(formatMoney(m.amountMinor, m.currency))}</b>${
        m.currency !== 'RUB' && m.amountRubMinor !== null
            ? `  <i>≈ ${esc(formatRub(m.amountRubMinor))} ${esc(tl('at the CBR rate', 'по курсу ЦБ'))}</i>`
            : ''
    }`;
    const lines = [
        head,
        who,
        '',
        money,
        `📅 ${esc(tl('until', 'до'))} <b>${esc(when(m.paidUntil, m.timeZone))}</b> (${esc(zoneLabel(m.paidUntil, m.timeZone))}) · ${esc(billingPeriodLabel(m.periodUnit, m.periodCount))}`,
    ];
    if (m.domain) lines.push(`🌐 ${esc(m.domain)}`);
    if (m.nodes.length > 0) {
        const label =
            m.kind === 'cert'
                ? tl('Deployed on', 'Развёрнут на')
                : m.nodes.length > 1
                  ? tl('Nodes', 'Ноды')
                  : tl('Node', 'Нода');
        lines.push(`🖥 ${esc(label)}: ${m.nodes.map((node) => esc(node.name)).join(', ')}`);
    }
    if (m.note) lines.push(`📝 <i>${esc(m.note.slice(0, 200))}</i>`);
    const down = m.nodes.filter((node) => node.down);
    if (m.state === 'overdue' && down.length > 0) {
        const names = down.map((node) => node.name).join(', ');
        lines.push(
            '',
            `⚠️ <b>${esc(
                down.length > 1
                    ? tl(`Nodes ${names} are not responding`, `Ноды ${names} не на связи`)
                    : tl(`Node ${names} is not responding`, `Нода ${names} не на связи`),
            )}</b> — ${esc(tl('possibly because of non-payment.', 'возможно, из-за неоплаты.'))}`,
        );
    }
    lines.push(
        '',
        `<i>${esc(tl('Billing · after paying, mark the extension in the panel', 'Биллинг · после оплаты отметьте продление в панели'))}</i>`,
    );
    return lines.join('\n');
}
