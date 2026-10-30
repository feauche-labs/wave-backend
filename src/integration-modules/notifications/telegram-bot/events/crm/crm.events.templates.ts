import dayjs from 'dayjs';

import { EVENTS, TCRMEvents } from '@libs/contracts/constants';

import { tl } from '@modules/wave/wave-language';

import { CrmEvent } from '@integration-modules/notifications/interfaces';

export type CrmEventsTemplate = (event: CrmEvent) => string | null;

const paymentInfo = (e: CrmEvent) => `
<tg-emoji emoji-id='5264733042710181045'>🏢</tg-emoji> <b>${tl('Provider', 'Провайдер')}:</b> <code>${e.data.providerName}</code>
<tg-emoji emoji-id='5282843764451195532'>🖥️</tg-emoji> <b>${tl('Node', 'Нода')}:</b> <code>${e.data.nodeName}</code>
<tg-emoji emoji-id='5431897022456145283'>📆</tg-emoji> <b>${tl('Due Date', 'Срок оплаты')}:</b> <code>${dayjs(e.data.nextBillingAt).format('DD.MM.YYYY')}</code>
`;

const providerLink = (e: CrmEvent) => `🔗 <a href="${e.data.loginUrl}">${tl('Open Provider Panel', 'Открыть панель провайдера')}</a>`;

const getDaysPastDue = (e: CrmEvent) => Math.abs(dayjs().diff(dayjs(e.data.nextBillingAt), 'day'));

export const CRM_EVENTS_TEMPLATES: Record<TCRMEvents, CrmEventsTemplate> = {
    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_IN_7_DAYS]: (e) => `
<tg-emoji emoji-id='5431897022456145283'>📆</tg-emoji> <b>${tl('Payment Reminder', 'Напоминание об оплате')}</b>

${paymentInfo(e)}

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_IN_48HRS]: (e) => `
<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji> <b>${tl('Payment Alert - 2 Days Warning', 'Оплата через 2 дня')}</b>

${paymentInfo(e)}

<tg-emoji emoji-id='5219943216781995020'>⚡</tg-emoji> <i>${tl('Payment is due in 2 days!', 'Оплатить нужно через 2 дня!')}</i>

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_IN_24HRS]: (e) => `
<tg-emoji emoji-id='5395695537687123235'>🚨</tg-emoji> <b>${tl('URGENT: Payment Due Tomorrow!', 'СРОЧНО: оплата завтра!')}</b>

${paymentInfo(e)}

<tg-emoji emoji-id='5420315771991497307'>🔥</tg-emoji> <i>${tl('Payment is due tomorrow!', 'Оплатить нужно завтра!')}</i>

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_DUE_TODAY]: (e) => `
<tg-emoji emoji-id='5411225014148014586'>🔴</tg-emoji> <b>${tl('CRITICAL: Payment Due TODAY!', 'КРИТИЧНО: оплата сегодня!')}</b>

${paymentInfo(e)}

<tg-emoji emoji-id='5219943216781995020'>⚡</tg-emoji> <i>${tl('Payment must be completed today!', 'Оплатите сегодня!')}</i>

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_OVERDUE_24HRS]: (e) => `
<tg-emoji emoji-id='5472267631979405211'>❌</tg-emoji> <b>${tl('OVERDUE: First Notice', 'ПРОСРОЧКА: первое напоминание')}</b>

${paymentInfo(e)}
<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji> <b>${tl('Days Overdue', 'Дней просрочки')}:</b> <code>${getDaysPastDue(e)} ${tl('day(s)', 'дн.')}</code>

<tg-emoji emoji-id='5395695537687123235'>🚨</tg-emoji><i>${tl('Payment is overdue!', 'Оплата просрочена!')}</i>

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_OVERDUE_48HRS]: (e) => `
<tg-emoji emoji-id='5420315771991497307'>🔥</tg-emoji> <b>${tl('OVERDUE: Second Notice', 'ПРОСРОЧКА: второе напоминание')}</b>

${paymentInfo(e)}
<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji> <b>${tl('Days Overdue', 'Дней просрочки')}:</b> <code>${getDaysPastDue(e)} ${tl('day(s)', 'дн.')}</code>

<tg-emoji emoji-id='5219943216781995020'>⚡</tg-emoji> <i>${tl('Critical: Service suspension imminent!', 'Критично: сервер скоро отключат!')}</i>

${providerLink(e)}`,

    [EVENTS.CRM.INFRA_BILLING_NODE_PAYMENT_OVERDUE_7_DAYS]: (e) => `
<tg-emoji emoji-id='5370971163310693562'>💀</tg-emoji> <b>${tl('FINAL NOTICE: Service Termination Risk', 'ПОСЛЕДНЕЕ НАПОМИНАНИЕ: сервер могут удалить')}</b>

${paymentInfo(e)}
<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji> <b>${tl('Days Overdue', 'Дней просрочки')}:</b> <code>${getDaysPastDue(e)} ${tl('day(s)', 'дн.')}</code>

${providerLink(e)}`,
};
