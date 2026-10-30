import dayjs from 'dayjs';

import { prettyBytesUtil } from '@common/utils/bytes';
import { EVENTS, TUserEvents } from '@libs/contracts/constants';

import { tl } from '@modules/wave/wave-language';

import { UserEvent } from '@integration-modules/notifications/interfaces';

export type UsersEventsTemplate = (event: UserEvent) => string | null;

const separator = '➖➖➖➖➖➖➖➖➖';

const userHeader = (emoji: string, tag: string) => `${emoji} <b>#${tag}</b>\n${separator}`;

const userBasicInfo = (e: UserEvent) => `<b>${tl('Username', 'Пользователь')}:</b> <code>${e.user.username}</code>`;

const userFullInfo = (e: UserEvent) => `${userBasicInfo(e)}
<b>${tl('Traffic limit', 'Лимит трафика')}:</b> <code>${prettyBytesUtil(e.user.trafficLimitBytes)}</code>
<b>${tl('Valid until', 'Действует до')}:</b> <code>${dayjs(e.user.expireAt).format('DD.MM.YYYY HH:mm')} UTC</code>
<b>${tl('Sub', 'Подписка')}:</b> <code>${e.user.shortUuid}</code>`;

const includeInternalSquadsInfo = (e: UserEvent) => {
    if (e.user.activeInternalSquads.length > 0) {
        return `<b>${tl('Internal squads', 'Внутренние сквады')}:</b> <code>${e.user.activeInternalSquads.map((squad) => squad.name).join(', ')}</code>`;
    }
    return `<b>${tl('Internal squads', 'Внутренние сквады')}:</b> <code>-</code>`;
};

export const USERS_EVENTS_TEMPLATES: Record<TUserEvents, UsersEventsTemplate> = {
    [EVENTS.USER.CREATED]: (e) => `
${userHeader("<tg-emoji emoji-id='5361979468887893611'>🆕</tg-emoji>", tl('created', 'создан'))}
${userFullInfo(e)}
${includeInternalSquadsInfo(e)}`,

    [EVENTS.USER.MODIFIED]: (e) => `
${userHeader("<tg-emoji emoji-id='5334882760735598374'>📝</tg-emoji>", tl('modified', 'изменён'))}
${userFullInfo(e)}
${includeInternalSquadsInfo(e)}`,

    [EVENTS.USER.REVOKED]: (e) => `
${userHeader("<tg-emoji emoji-id='5264727218734524899'>🔄</tg-emoji>", tl('revoked', 'подписка_перевыпущена'))}
${userFullInfo(e)}
${includeInternalSquadsInfo(e)}`,

    [EVENTS.USER.DELETED]: (e) => `
${userHeader("<tg-emoji emoji-id='5258130763148172425'>🗑️</tg-emoji>", tl('deleted', 'удалён'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.DISABLED]: (e) => `
${userHeader("<tg-emoji emoji-id='5210952531676504517'>❌</tg-emoji>", tl('disabled', 'отключён'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.ENABLED]: (e) => `
${userHeader("<tg-emoji emoji-id='5427009714745517609'>✅</tg-emoji>", tl('enabled', 'включён'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.LIMITED]: (e) => `
${userHeader("<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji>", tl('limited', 'лимит_исчерпан'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.EXPIRED]: (e) => `
${userHeader("<tg-emoji emoji-id='5382194935057372936'>⏱️</tg-emoji>", tl('expired', 'истёк'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.TRAFFIC_RESET]: (e) => `
${userHeader("<tg-emoji emoji-id='5264727218734524899'>🔄</tg-emoji>", tl('traffic_reset', 'трафик_сброшен'))}
${userBasicInfo(e)}
<b>${tl('Traffic', 'Трафик')}:</b> <code>${prettyBytesUtil(e.user.userTraffic.usedTrafficBytes)}</code>`,

    [EVENTS.USER.FIRST_CONNECTED]: (e) => `
${userHeader("<tg-emoji emoji-id='5379999674193172777'>🔭</tg-emoji>", tl('first_connected', 'первое_подключение'))}
${userBasicInfo(e)}`,

    [EVENTS.USER.EXPIRATION]: (e) => {
        if (e.skipTelegramNotification || !e.meta || e.meta.expiration === undefined) return null;

        const hours = e.meta.expiration;
        const tag =
            hours < 0
                ? tl(`expires_in_${Math.abs(hours)}_hours`, `истекает_через_${Math.abs(hours)}_ч`)
                : tl(`expired_${hours}_hours_ago`, `истёк_${hours}_ч_назад`);

        return `
${userHeader("<tg-emoji emoji-id='5382194935057372936'>⏱️</tg-emoji>", tag)}
${userBasicInfo(e)}`;
    },

    [EVENTS.USER.BANDWIDTH_USAGE_THRESHOLD_REACHED]: (e) => {
        if (e.skipTelegramNotification) return null;
        return `
${userHeader("<tg-emoji emoji-id='5447644880824181073'>⚠️</tg-emoji>", tl('bandwidth_usage_threshold_reached', 'порог_трафика'))}
${userBasicInfo(e)}
<b>${tl('Traffic', 'Трафик')}:</b> <code>${prettyBytesUtil(e.user.userTraffic.usedTrafficBytes)}</code>
<b>${tl('Limit', 'Лимит')}:</b> <code>${prettyBytesUtil(e.user.trafficLimitBytes)}</code>
<b>${tl('Threshold', 'Порог')}:</b> <code>${e.user.lastTriggeredThreshold}%</code>`;
    },

    [EVENTS.USER.NOT_CONNECTED]: (e) => {
        if (e.skipTelegramNotification || !e.meta) return null;
        return `
${userHeader("<tg-emoji emoji-id='5382194935057372936'>⏱️</tg-emoji>", tl(`not_connected_after_${e.meta.notConnectedAfterHours}_hours`, `не_подключался_${e.meta.notConnectedAfterHours}_ч`))}
${userBasicInfo(e)}`;
    },
};
