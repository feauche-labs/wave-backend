import dayjs from 'dayjs';

import { EVENTS, TServiceEvents, TErrorsEvents } from '@libs/contracts/constants';

import { tl } from '@modules/wave/wave-language';

import { ServiceEvent, CustomErrorEvent } from '@integration-modules/notifications/interfaces';

import { IInlineKeyboard } from '@queue/notifications/telegram-bot-logger/interfaces/inline-keyboard.interface';

export type ServiceEventsTemplate = (event: ServiceEvent) => {
    message: string;
    keyboard?: IInlineKeyboard[];
} | null;
export type ErrorsEventsTemplate = (event: CustomErrorEvent) => string | null;

const separator = '➖➖➖➖➖➖➖➖➖';

export const SERVICE_EVENTS_TEMPLATES: Record<TServiceEvents, ServiceEventsTemplate> = {
    [EVENTS.SERVICE.PANEL_STARTED]: (e) => ({
        message: `
<tg-emoji emoji-id='5418304400152096012'>🌊</tg-emoji> <b>#${tl('panel_started', 'панель_запущена')}</b>
${separator}
<tg-emoji emoji-id='5461117441612462242'>✅</tg-emoji> Wave v${e.data.panelVersion} ${tl('is up and running.', 'запущена и работает.')}`,
    }),
    [EVENTS.SERVICE.LOGIN_ATTEMPT_FAILED]: (e) => ({
        message: `
<tg-emoji emoji-id='5330115548900501467'>🔑</tg-emoji> <tg-emoji emoji-id='5472267631979405211'>❌</tg-emoji><b>#${tl('login_attempt_failed', 'неудачный_вход')}</b>
${separator}
<tg-emoji emoji-id='5256143829672672750'>👥</tg-emoji> <code>${e.data.loginAttempt?.username}</code>
<tg-emoji emoji-id='5330115548900501467'>🔑</tg-emoji> <b>${tl('Password', 'Пароль')}:</b> <code>${e.data.loginAttempt?.password}</code>
<tg-emoji emoji-id='5447410659077661506'>🌐</tg-emoji> <b>IP:</b> <code>${e.data.loginAttempt?.ip}</code>
<tg-emoji emoji-id='5460756166143405924'>💻</tg-emoji> <b>${tl('User agent', 'Браузер')}:</b> <code>${e.data.loginAttempt?.userAgent}</code>
<tg-emoji emoji-id='5443038326535759644'>💬</tg-emoji> <b>${tl('Description', 'Описание')}:</b> <code>${e.data.loginAttempt?.description}</code>`,
    }),
    [EVENTS.SERVICE.LOGIN_ATTEMPT_SUCCESS]: (e) => ({
        message: `
<tg-emoji emoji-id='5330115548900501467'>🔑</tg-emoji> <tg-emoji emoji-id='5461117441612462242'>✅</tg-emoji> <b>#${tl('login_attempt_success', 'успешный_вход')}</b>
${separator}
<tg-emoji emoji-id='5256143829672672750'>👥</tg-emoji> <code>${e.data.loginAttempt?.username}</code>
<tg-emoji emoji-id='5447410659077661506'>🌐</tg-emoji> <b>IP:</b> <code>${e.data.loginAttempt?.ip}</code>
<tg-emoji emoji-id='5460756166143405924'>💻</tg-emoji> <b>${tl('User agent', 'Браузер')}:</b> <code>${e.data.loginAttempt?.userAgent}</code>
<tg-emoji emoji-id='5443038326535759644'>💬</tg-emoji> <b>${tl('Description', 'Описание')}:</b> <code>${e.data.loginAttempt?.description}</code>`,
    }),
    [EVENTS.SERVICE.SUBPAGE_CONFIG_CHANGED]: (e) => ({
        message: `
<tg-emoji emoji-id='5334882760735598374'>📝</tg-emoji> <b>#${tl('subpage_config_changed', 'конфиг_страницы_подписки_изменён')}</b>
${separator}
<b>${tl('Action', 'Действие')}:</b> <code>${e.data.subpageConfig!.action}</code>
<b>UUID:</b> <code>${e.data.subpageConfig!.uuid}</code>`,
    }),
    [EVENTS.SERVICE.API_TOKEN_CREATED]: (e) => ({
        message: `
<tg-emoji emoji-id='5334882760735598374'>📝</tg-emoji> <b>#${tl('api_token_created', 'токен_api_создан')}</b>
${separator}
<b>${tl('Name', 'Название')}:</b> <code>${e.data.apiToken!.name}</code>
<b>${tl('Expire at', 'Действует до')}:</b> <tg-time unix="${dayjs(e.data.apiToken!.expireAt).unix()}" format="DT">${dayjs(e.data.apiToken!.expireAt).format('DD.MM.YYYY HH:mm:ss')}</tg-time>
<b>${tl('Scopes', 'Права')}:</b> <code>${e.data.apiToken!.scopes.length}</code>
<b>UUID:</b> <code>${e.data.apiToken!.uuid}</code>`,
    }),
    [EVENTS.SERVICE.API_TOKEN_DELETED]: (e) => ({
        message: `
<tg-emoji emoji-id='5334882760735598374'>📝</tg-emoji> <b>#${tl('api_token_deleted', 'токен_api_удалён')}</b>
${separator}
<b>${tl('Name', 'Название')}:</b> <code>${e.data.apiToken!.name}</code>
<b>${tl('Expire at', 'Действует до')}:</b> <tg-time unix="${dayjs(e.data.apiToken!.expireAt).unix()}" format="DT">${dayjs(e.data.apiToken!.expireAt).format('DD.MM.YYYY HH:mm:ss')}</tg-time>
<b>${tl('Scopes', 'Права')}:</b> <code>${e.data.apiToken!.scopes.length}</code>
<b>UUID:</b> <code>${e.data.apiToken!.uuid}</code>`,
    }),
};

export const ERRORS_EVENTS_TEMPLATES: Record<TErrorsEvents, ErrorsEventsTemplate> = {
    [EVENTS.ERRORS.BANDWIDTH_USAGE_THRESHOLD_REACHED_MAX_NOTIFICATIONS]: (e) => `
<tg-emoji emoji-id='5276089339967716971'>📢</tg-emoji> <b>#${tl('bandwidth_usage_threshold_reached_max_notifications', 'лимит_уведомлений_о_трафике')}</b>
${separator}
<b>${tl('Description', 'Описание')}:</b> <code>${e.data.description}</code>`,
};
