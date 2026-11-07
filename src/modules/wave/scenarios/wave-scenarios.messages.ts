import { esc } from '../monitor/wave-monitor.messages';
import { tl } from '../wave-language';

/**
 * Wave: сообщения сценариев в Telegram — ответом на сообщение события ноды: что сделано с хостами, тормоз
 * «не больше чем у 2 нод разом», возврат как было. Переключение на резервный IP и итог проверки по ключу пишут
 * свои сообщения сами.
 */

const line = (label: string, value: string) => `<b>${esc(label)}:</b> ${value}`;

export interface IWaveScenarioHostsDone {
    changed: number;
    failed: number;
    sample: null | { from: string; to: string };
    shared: string[];
    total: number;
}

export function scenarioHostsMessage(data: {
    disable: IWaveScenarioHostsDone | null;
    nodeName: string;
    rename: IWaveScenarioHostsDone | null;
    restore: boolean;
}): string {
    const body: string[] = [];
    if (data.disable && (data.disable.changed || data.disable.failed))
        body.push(
            line(
                tl('Hosts disabled', 'Отключены хосты'),
                `${data.disable.changed} ${tl('of', 'из')} ${data.disable.total}${
                    data.disable.failed
                        ? ` · ${tl('failed', 'не вышло')} ${data.disable.failed}`
                        : ''
                } — ${esc(tl('the server left the subscription', 'сервер пропал из подписки'))}`,
            ),
        );
    if (data.rename && (data.rename.changed || data.rename.failed))
        body.push(
            line(
                tl('Host name changed', 'Имя хоста изменено'),
                `${data.rename.changed} ${tl('of', 'из')} ${data.rename.total}${
                    data.rename.sample
                        ? ` · «${esc(data.rename.sample.from)}» → «${esc(data.rename.sample.to)}»`
                        : ''
                }`,
            ),
        );
    const shared = [...(data.disable?.shared ?? []), ...(data.rename?.shared ?? [])];
    if (shared.length)
        body.push(
            line(
                tl('Not touched', 'Не тронуты'),
                `${[...new Set(shared)].map((name) => `«${esc(name)}»`).join(', ')} — ${esc(
                    tl('shared with other nodes', 'общие с другими нодами'),
                )}`,
            ),
        );
    return [
        `🛠 <b>${esc(tl('Scenario', 'Сценарий'))}</b> · <b>${esc(data.nodeName)}</b>`,
        '',
        ...body,
        '',
        `<i>${esc(
            data.restore
                ? tl(
                      'Everything comes back by itself when the event is over.',
                      'Всё вернётся само, когда событие закончится.',
                  )
                : tl(
                      'Automatic restore is off — use «Restore now» on the event page.',
                      'Возврат выключен — верните кнопкой «Вернуть сейчас» на странице события.',
                  ),
        )}</i>`,
    ].join('\n');
}

export function scenarioBrakeMessage(nodeName: string, nodes: number): string {
    return [
        `⚠️ <b>${esc(tl('Scenario: hosts are not disabled', 'Сценарий: хосты не отключены'))}</b> · <b>${esc(nodeName)}</b>`,
        '',
        esc(
            tl(
                `The scenario has already disabled hosts of ${nodes} nodes — maybe the trouble is with the panel itself. Check by hand.`,
                `Сценарий уже отключил хосты у ${nodes} нод — вдруг беда у самой панели. Проверьте вручную.`,
            ),
        ),
    ].join('\n');
}

export function scenarioRestoredMessage(data: {
    by: null | string;
    enabled: number;
    held: number;
    manual: string[];
    nodeName: string;
    renamed: number;
}): string {
    const body: string[] = [];
    if (data.enabled) body.push(line(tl('Hosts enabled', 'Хосты включены'), String(data.enabled)));
    if (data.renamed) body.push(line(tl('Names back', 'Имена прежние'), String(data.renamed)));
    if (data.manual.length)
        body.push(
            line(
                tl('Edited by hand — left as is', 'Правили вручную — не трогали'),
                data.manual.map((name) => `«${esc(name)}»`).join(', '),
            ),
        );
    if (data.held)
        body.push(
            esc(
                tl(
                    'Some changes are also held by another event of the node — they come back when it is over too.',
                    'Часть изменений держит ещё одно событие ноды — вернутся, когда закончится и оно.',
                ),
            ),
        );
    return [
        `↩️ <b>${esc(tl('Scenario restored everything', 'Сценарий вернул как было'))}</b> · <b>${esc(data.nodeName)}</b>`,
        ...(body.length ? ['', ...body] : []),
        ...(data.by ? ['', `<i>${esc(tl('manually', 'вручную'))} · ${esc(data.by)}</i>`] : []),
    ].join('\n');
}
