import { tl, waveLanguage } from '../wave-language';
import { IWaveIncident } from './wave-incidents.service';
import { TWaveIncidentKind } from './wave-monitor.types';

/**
 * Wave: тексты сообщений о событиях нод — как в nodeservice: значок и заголовок, нода и адрес,
 * суть короткими строками с жирными подписями, внизу курсивом «когда открыто · насколько важно».
 */

/** Экранирование для parse_mode=HTML. */
export const esc = (value: unknown): string =>
    String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');

const ru = () => waveLanguage() === 'ru';

export function timeIn(date: Date, timeZone: string): string {
    try {
        return new Intl.DateTimeFormat(ru() ? 'ru-RU' : 'en-GB', {
            hour: '2-digit',
            minute: '2-digit',
            timeZone,
        }).format(date);
    } catch {
        return date.toISOString().slice(11, 16);
    }
}

/** «30 ноября, 16:00» в поясе панели — дата срока без «через час» (такие слова устаревают). */
export function dateTimeIn(date: Date, timeZone: string): string {
    try {
        return new Intl.DateTimeFormat(ru() ? 'ru-RU' : 'en-GB', {
            day: 'numeric',
            month: 'long',
            hour: '2-digit',
            minute: '2-digit',
            timeZone,
        })
            .format(date)
            .replace(' в ', ', ');
    } catch {
        return date.toISOString().slice(0, 16).replace('T', ' ');
    }
}

interface IPaymentHint {
    kind: 'rent' | 'server';
    overdue: boolean;
    paidUntil: string;
    providerName: null | string;
    title: string;
}

/**
 * Подсказка про оплату к событию «Нода не на связи» (окно оплаты, как в nodeservice). Проверок блокировок ещё нет,
 * поэтому это «проверьте оплату», а не вывод.
 */
export function paymentHintLine(payment: unknown, timeZone: string): null | string {
    const p = payment as IPaymentHint | null | undefined;
    if (!p || !p.paidUntil) return null;
    const what =
        p.kind === 'rent' ? tl('Rent', 'Оплата аренды') : tl('Server payment', 'Оплата сервера');
    const where = `«${esc(p.title)}»${p.providerName ? ` · ${esc(p.providerName)}` : ''}`;
    const when = dateTimeIn(new Date(p.paidUntil), timeZone);
    return p.overdue
        ? `💳 <b>${what} ${tl('is overdue since', 'просрочена с')} ${when}</b> — ${tl(
              'check whether this is the reason',
              'проверьте, не в этом ли причина',
          )}. ${where}`
        : `💳 <b>${tl('Payment due', 'Срок оплаты')}: ${when}</b> — ${tl(
              'check the payment: the provider may cut off a bit earlier',
              'проверьте оплату: у провайдера деньги могут кончиться чуть раньше',
          )}. ${where}`;
}

/** Сколько длилось — словами: «меньше минуты», «1 мин 30 с», «12 мин», «2 ч 5 мин». */
export function duration(seconds: number): string {
    const sec = Math.max(0, Math.floor(seconds));
    const [m, s, h, less] = ru()
        ? ['мин', 'с', 'ч', 'меньше минуты']
        : ['min', 's', 'h', 'less than a minute'];
    if (sec < 60) return less;
    const min = Math.floor(sec / 60);
    if (min < 10) return sec % 60 ? `${min} ${m} ${sec % 60} ${s}` : `${min} ${m}`;
    if (min < 60) return `${min} ${m}`;
    const hours = Math.floor(min / 60);
    if (hours < 48) return min % 60 ? `${hours} ${h} ${min % 60} ${m}` : `${hours} ${h}`;
    const days = Math.floor(hours / 24);
    return ru() ? `${days} дн ${hours % 24} ч` : `${days} d ${hours % 24} h`;
}

const num = (value: unknown, digits = 0): string => {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString(ru() ? 'ru-RU' : 'en-US', { maximumFractionDigits: digits });
};

export function countryName(code: null | string | undefined): string {
    if (!code || code === 'XX') return tl('Unknown', 'Неизвестно');
    try {
        return new Intl.DisplayNames([ru() ? 'ru' : 'en'], { type: 'region' }).of(code) ?? code;
    } catch {
        return code;
    }
}

const TITLES: Record<TWaveIncidentKind, [string, string]> = {
    node_down: ['Node is not responding', 'Нода не на связи'],
    cpu_high: ['High load', 'Высокая нагрузка'],
    mem_high: ['Memory is full', 'Память заполнена'],
    channel_high: ['Channel overloaded', 'Канал перегружен'],
    online_drop: ['Online dropped', 'Онлайн упал'],
    wave: ['Wave', 'Волна'],
};

export const incidentTitle = (kind: TWaveIncidentKind): string => tl(...TITLES[kind]);

const nodeLine = (incident: IWaveIncident) => {
    const address = incident.details.address;
    return `<b>${esc(incident.nodeName)}</b>${address ? ` · <code>${esc(address)}</code>` : ''}`;
};

const line = (label: string, value: string) => `<b>${esc(label)}:</b> ${value}`;

/** Сообщение об открытии события. repeat — тот же сбой повторился вскоре после прошлого. */
export function openMessage(incident: IWaveIncident, timeZone: string, repeat = false): string {
    const d = incident.details;
    const crit = incident.severity === 'crit';
    const icon = crit ? '🔴' : '🟡';
    const title = repeat
        ? `${tl('Again', 'Снова')}: ${incidentTitle(incident.kind).toLowerCase()}`
        : incidentTitle(incident.kind);
    const body: string[] = [];
    if (d.providerName) body.push(line(tl('Provider', 'Провайдер'), esc(d.providerName)));

    switch (incident.kind) {
        case 'node_down': {
            if (d.reason)
                body.push(line(tl('Reason', 'Причина'), esc(String(d.reason).slice(0, 200))));
            if (d.onlineBefore !== null && d.onlineBefore !== undefined) {
                body.push(line(tl('Online before', 'Онлайн до сбоя'), num(d.onlineBefore)));
            }
            const payment = paymentHintLine(d.payment, timeZone);
            if (payment) body.push('', payment);
            break;
        }
        case 'cpu_high':
            body.push(
                line(
                    tl('Load', 'Нагрузка'),
                    `${num(d.value, 2)} ${tl('per core', 'на ядро')} · ${tl('lasts', 'держится')} ${duration(Number(d.minutes ?? 2) * 60)}`,
                ),
                line(tl('Threshold', 'Порог'), `${num(d.threshold, 1)}`),
            );
            break;
        case 'mem_high':
            body.push(
                line(
                    tl('Used', 'Занято'),
                    `${num(d.value)} % · ${tl('lasts', 'держится')} ${duration(Number(d.minutes ?? 2) * 60)}`,
                ),
                line(tl('Threshold', 'Порог'), `${num(d.threshold)} %`),
            );
            break;
        case 'channel_high': {
            const mbps = (Number(d.value) / 100) * Number(d.limitMbps);
            body.push(
                line(
                    tl('Channel', 'Канал'),
                    `${num(mbps)} ${tl('of', 'из')} ${num(d.limitMbps)} ${tl('Mbit/s', 'Мбит/с')} (${num(d.value)} %)`,
                ),
                line(tl('Threshold', 'Порог'), `${num(d.threshold)} %`),
            );
            break;
        }
        case 'online_drop': {
            const base = Number(d.baseline);
            const low = Number(d.low);
            body.push(
                line(
                    tl('Online', 'Онлайн'),
                    `${num(low)} · ${tl('usually', 'обычно')} ${num(base)} (−${num(base ? (1 - low / base) * 100 : 0)} %)`,
                ),
            );
            break;
        }
        default:
            break;
    }

    const footer = `${tl('opened at', 'событие открыто в')} ${timeIn(incident.openedAt, timeZone)} · ${
        crit ? tl('critical', 'критичное') : tl('warning', 'предупреждение')
    }`;
    return [
        `${icon} <b>${esc(title)}</b>`,
        nodeLine(incident),
        '',
        ...body,
        '',
        `<i>${esc(footer)}</i>`,
    ]
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
}

/** Ответ на сообщение о событии, когда оно закрылось. null — ничего не отправлять. */
export function resolvedMessage(incident: IWaveIncident): null | string {
    const d = incident.details;
    const by = incident.resolvedBy ?? '';
    const lasted = incident.resolvedAt
        ? duration((incident.resolvedAt.getTime() - incident.openedAt.getTime()) / 1000)
        : null;

    if (by.startsWith('manual:')) {
        return `☑️ <b>${tl('Closed manually', 'Закрыто вручную')}</b> · ${esc(by.slice(7))}`;
    }
    const closedFor: Record<string, [string, string]> = {
        disabled: [
            'Node disabled in the panel — event closed',
            'Нода отключена в панели — событие закрыто',
        ],
        deleted: ['Node deleted — event closed', 'Нода удалена — событие закрыто'],
        maintenance: [
            'Node is under maintenance — event closed',
            'Нода на обслуживании — событие закрыто',
        ],
        check_disabled: [
            'Check turned off in settings — event closed',
            'Проверка выключена в настройках — событие закрыто',
        ],
    };
    if (closedFor[by]) return `☑️ ${esc(tl(...closedFor[by]))}`;
    // Нагрузку упавшей ноды закрыло само событие «не на связи» — отдельного сообщения не нужно.
    if (by !== 'auto') return null;

    const head = (title: string) => [`✅ <b>${esc(title)}</b>`, nodeLine(incident), ''];
    switch (incident.kind) {
        case 'node_down': {
            const lines = head(tl('Recovered', 'Восстановление'));
            lines.push(line(tl('Was down', 'Не было связи'), duration(Number(d.downForSec ?? 0))));
            if (d.onlineNow !== null && d.onlineNow !== undefined) {
                const before =
                    d.onlineBefore !== null && d.onlineBefore !== undefined
                        ? ` · ${num(d.onlineBefore)} ${tl('before', 'до сбоя')}`
                        : '';
                lines.push(
                    line(
                        tl('Online', 'Онлайн'),
                        `${num(d.onlineNow)} ${tl('now', 'сейчас')}${before}`,
                    ),
                );
            }
            return lines.join('\n');
        }
        case 'cpu_high':
            return [
                ...head(tl('Load is back to normal', 'Нагрузка в норме')),
                line(
                    tl('Now', 'Сейчас'),
                    `${num(d.valueNow, 2)} ${tl('per core', 'на ядро')} · ${tl('peak', 'пик')} ${num(d.peak, 2)}`,
                ),
                ...(lasted ? [line(tl('Lasted', 'Длилось'), lasted)] : []),
            ].join('\n');
        case 'mem_high':
            return [
                ...head(tl('Memory is back to normal', 'Память в норме')),
                line(
                    tl('Now', 'Сейчас'),
                    `${num(d.valueNow)} % · ${tl('peak', 'пик')} ${num(d.peak)} %`,
                ),
                ...(lasted ? [line(tl('Lasted', 'Длилось'), lasted)] : []),
            ].join('\n');
        case 'channel_high':
            return [
                ...head(tl('Channel is back to normal', 'Канал в норме')),
                line(
                    tl('Now', 'Сейчас'),
                    `${num(d.valueNow)} % · ${tl('peak', 'пик')} ${num(d.peak)} %`,
                ),
                ...(lasted ? [line(tl('Lasted', 'Длилось'), lasted)] : []),
            ].join('\n');
        case 'online_drop':
            return [
                ...head(tl('Online is back', 'Онлайн вернулся')),
                line(
                    tl('Online', 'Онлайн'),
                    `${num(d.onlineNow)} ${tl('now', 'сейчас')} · ${tl('was', 'было')} ${num(d.low)} · ${tl('usually', 'обычно')} ${num(d.baseline)}`,
                ),
                ...(lasted ? [line(tl('Lasted', 'Длилось'), lasted)] : []),
            ].join('\n');
        default:
            return null;
    }
}

export function reminderMessage(incident: IWaveIncident, hours: number): string {
    const lasted = duration((Date.now() - incident.openedAt.getTime()) / 1000);
    const title =
        incident.kind === 'wave'
            ? tl(`The wave is still going — ${lasted}`, `Волна всё ещё идёт — ${lasted}`)
            : tl(`Still not responding — ${lasted}`, `Всё ещё не на связи — ${lasted}`);
    const next = tl(`reminder, next in ${hours} h`, `напоминание, следующее через ${hours} ч`);
    return `⏰ <b>${esc(title)}</b>\n<i>${esc(next)}</i>`;
}

export interface IWaveGroupNode {
    name: string;
    /** Нода в волне: с какого времени не на связи. */
    since?: Date;
    /** down — не на связи; back — вернулась сама; closed — её событие закрыли вручную; up — на связи. */
    state: 'back' | 'closed' | 'down' | 'up';
    /** Оплата этой ноды в «окне оплаты»: просрочена или подходит к сроку. */
    payment?: { overdue: boolean };
}

const manualBy = (incident: IWaveIncident) =>
    incident.resolvedBy?.startsWith('manual:') ? incident.resolvedBy.slice(7) : null;

/** Сообщение волны — одно на всю волну, правится без звука по мере изменений. */
export function waveMessage(
    wave: IWaveIncident,
    nodes: IWaveGroupNode[],
    timeZone: string,
    finished: boolean,
): string {
    const group = esc(wave.groupName);
    const down = nodes.filter((node) => node.state === 'down').length;
    const lasted = duration(
        ((wave.resolvedAt ?? new Date()).getTime() - wave.openedAt.getTime()) / 1000,
    );
    const closedBy = manualBy(wave);
    const head = finished
        ? `🌊 <b>${tl('Wave', 'Волна')} · ${group} — ${closedBy ? tl('closed', 'закрыта') : tl('over', 'закончилась')}</b>`
        : `🌊 <b>${tl('Wave', 'Волна')} · ${group}</b>`;
    const summary = !finished
        ? tl(
              `Not responding: ${down} of ${nodes.length} nodes`,
              `Не на связи ${down} из ${nodes.length} нод`,
          )
        : closedBy
          ? tl(
                `Closed manually: ${esc(closedBy)} · lasted ${lasted}`,
                `Закрыта вручную: ${esc(closedBy)} · длилась ${lasted}`,
            )
          : tl(
                `All nodes are back · lasted ${lasted}`,
                `Все ноды снова на связи · длилась ${lasted}`,
            );
    const order = { down: 0, closed: 1, back: 2, up: 3 } as const;
    const rows = [...nodes]
        .sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name))
        .slice(0, 40)
        .map((node) => {
            switch (node.state) {
                case 'down':
                    return `🔴 <b>${esc(node.name)}</b> — ${tl('since', 'с')} ${node.since ? timeIn(node.since, timeZone) : '—'}${
                        node.payment
                            ? ` · 💳 ${node.payment.overdue ? tl('payment overdue', 'оплата просрочена') : tl('payment due soon', 'срок оплаты близко')}`
                            : ''
                    }`;
                case 'closed':
                    return `⚪ <b>${esc(node.name)}</b> — ${tl('closed manually', 'закрыто вручную')}`;
                case 'back':
                    return `🟢 <b>${esc(node.name)}</b> — ${tl('back online', 'снова на связи')}`;
                default:
                    return `🟢 <b>${esc(node.name)}</b> — ${tl('online', 'на связи')}`;
            }
        });
    const footer = `${tl('the wave started at', 'волна началась в')} ${timeIn(wave.openedAt, timeZone)}`;
    // Сбой сразу у нескольких — оплата не в заголовке, только «заодно проверьте» (правило из nodeservice).
    const paymentNote =
        !finished && nodes.some((node) => node.state === 'down' && node.payment)
            ? [
                  '',
                  `💳 ${tl(
                      'Also check the payment of the marked nodes.',
                      'Заодно проверьте оплату у отмеченных нод.',
                  )}`,
              ]
            : [];
    return [head, summary, '', ...rows, ...paymentNote, '', `<i>${esc(footer)}</i>`].join('\n');
}

export function waveEndMessage(wave: IWaveIncident): string {
    const lasted = duration(
        ((wave.resolvedAt ?? new Date()).getTime() - wave.openedAt.getTime()) / 1000,
    );
    const closedBy = manualBy(wave);
    return closedBy
        ? `☑️ <b>${tl('The wave was closed manually', 'Волна закрыта вручную')}</b> · ${esc(closedBy)} · ${tl('lasted', 'длилась')} ${lasted}`
        : `✅ <b>${tl('The wave is over', 'Волна закончилась')}</b> · ${tl('lasted', 'длилась')} ${lasted}`;
}
