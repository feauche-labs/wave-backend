import dayjs from 'dayjs';

import { prettyBytesUtil } from '@common/utils/bytes';
import { EVENTS, TNodeEvents } from '@libs/contracts/constants';

import { tl } from '@modules/wave/wave-language';

import { NodeEvent } from '@integration-modules/notifications/interfaces';

export type NodesEventsTemplate = (event: NodeEvent) => string | null;

const separator = '➖➖➖➖➖➖➖➖➖';

const nodeHeader = (emoji: string, tag: string, subtitle?: string) => {
    const header = `${emoji} <b>#${tag}</b>`;
    return subtitle ? `${header}\n<b>${subtitle}</b>\n${separator}` : `${header}\n${separator}`;
};

const nodeBasicInfo = (e: NodeEvent) => `
<b>${tl('Name', 'Название')}:</b> <code>${e.node.name}</code>
<b>${tl('Address', 'Адрес')}:</b> <code>${e.node.address}</code>
`;

export const NODES_EVENTS_TEMPLATES: Record<TNodeEvents, NodesEventsTemplate> = {
    [EVENTS.NODE.CREATED]: (e) => `
${nodeHeader('<tg-emoji emoji-id="5282843764451195532">🖥️</tg-emoji>', tl('nodeCreated', 'нода_создана'))}
${nodeBasicInfo(e)}`,

    [EVENTS.NODE.MODIFIED]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5334882760735598374'>📝</tg-emoji>", tl('nodeModified', 'нода_изменена'))}
${nodeBasicInfo(e)}`,

    [EVENTS.NODE.DISABLED]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji>", tl('nodeDisabled', 'нода_выключена'))}
${nodeBasicInfo(e)}`,

    [EVENTS.NODE.ENABLED]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5206607081334906820'>🟩</tg-emoji>", tl('nodeEnabled', 'нода_включена'))}
${nodeBasicInfo(e)}`,

    [EVENTS.NODE.DELETED]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5370971163310693562'>💀</tg-emoji>", tl('nodeDeleted', 'нода_удалена'), tl('Node deleted', 'Нода удалена'))}
${nodeBasicInfo(e)}`,

    [EVENTS.NODE.CONNECTION_LOST]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5447183459602669338'>🚨</tg-emoji>", tl('nodeConnectionLost', 'нода_недоступна'), tl('Connection to node lost', 'Связь с нодой потеряна'))}
<b>${tl('Name', 'Название')}:</b> <code>${e.node.name}</code>
<b>${tl('Reason', 'Причина')}:</b> <code>${e.node.lastStatusMessage}</code>
<b>${tl('Last status change', 'Последнее изменение')}:</b> <code>${dayjs(e.node.lastStatusChange).format('DD.MM.YYYY HH:mm')}</code>
<b>${tl('Address', 'Адрес')}:</b> <code>${e.node.address}:${e.node.port}</code>`,

    [EVENTS.NODE.CONNECTION_RESTORED]: (e) => `
${nodeHeader("<tg-emoji emoji-id='5449683594425410231'>❇️</tg-emoji>", tl('nodeConnectionRestored', 'нода_снова_в_сети'), tl('Connection to node restored', 'Связь с нодой восстановлена'))}
<b>${tl('Name', 'Название')}:</b> <code>${e.node.name}</code>
<b>${tl('Reason', 'Причина')}:</b> <code>${e.node.lastStatusMessage}</code>
<b>${tl('Last status change', 'Последнее изменение')}:</b> <code>${dayjs(e.node.lastStatusChange).format('DD.MM.YYYY HH:mm')}</code>
<b>${tl('Address', 'Адрес')}:</b> <code>${e.node.address}:${e.node.port}</code>`,

    [EVENTS.NODE.TRAFFIC_NOTIFY]: (e) => {
        const used = prettyBytesUtil(Number(e.node.trafficUsedBytes), true, 3, true);
        const limit = prettyBytesUtil(Number(e.node.trafficLimitBytes), true, 3, true);
        return `
${nodeHeader("<tg-emoji emoji-id='5431577498364158238'>📊</tg-emoji>", tl('nodeTrafficNotify', 'трафик_ноды'), tl('Bandwidth limit reached', 'Достигнут лимит трафика'))}
<tg-emoji emoji-id='5447410659077661506'>🌐</tg-emoji> <code>${used}</code> <b>/</b> <code>${limit}</code>
<b>${tl('Name', 'Название')}:</b> <code>${e.node.name}</code>
<b>${tl('Address', 'Адрес')}:</b> <code>${e.node.address}:${e.node.port}</code>
<b>${tl('Traffic reset day', 'День сброса трафика')}:</b> <code>${e.node.trafficResetDay}</code>
<b>${tl('Percent', 'Процент')}:</b> <code>${e.node.notifyPercent} %</code>`;
    },
};
