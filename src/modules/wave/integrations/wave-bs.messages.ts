import { tl } from '../wave-language';

/** Wave: сообщения в Telegram о мостах BS Checker — раздел «Интеграции» в настройках уведомлений. */

const esc = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Что случилось с мостом: сервер точки WebSocket или выходы аренды TCP/UDP. */
export interface IBsBridgeChange {
    /** ws — сервер точки WebSocket; rental — выходы аренды. */
    kind: 'rental' | 'ws';
    /** Сервер: нода или адрес, подсказка сервиса. */
    lines: { hint: null | string; label: string }[];
    point: string;
    /** up — снова работает; down — не отвечает; backup — у аренды работает резервный выход. */
    state: 'backup' | 'down' | 'up';
}

/** Сводка за один обход: что перестало работать (или что снова работает) — одним сообщением. */
export function bsBridgesMessage(changes: IBsBridgeChange[], up: boolean): string {
    const title = up
        ? tl('BS Checker bridges work again', 'Мосты BS Checker снова работают')
        : tl('BS Checker bridges: problems', 'Мосты BS Checker: неполадки');
    const what = (change: IBsBridgeChange) =>
        change.state === 'up'
            ? change.kind === 'ws'
                ? tl('the server answers the point again', 'сервер снова отвечает точке')
                : tl('the main exit works again', 'снова работает основной выход')
            : change.state === 'backup'
              ? tl(
                    'the main exit does not answer — the backup works',
                    'основной выход не отвечает — работает резервный',
                )
              : change.kind === 'ws'
                ? tl('the server does not answer the point', 'сервер не отвечает точке')
                : tl('the exits do not answer', 'выходы не отвечают');
    const blocks = changes.map((change) =>
        [
            `<b>${esc(change.point)}</b> — ${esc(what(change))}`,
            ...change.lines.map(
                (line) => `• ${esc(line.label)}${line.hint ? ` — ${esc(line.hint)}` : ''}`,
            ),
        ].join('\n'),
    );
    // У аренды нет «Настроек подключения» — для неё свой совет.
    const advice = up
        ? null
        : changes.some((change) => change.kind === 'ws')
          ? tl(
                'Clients of these bridges go to the other servers; with no working server they cannot connect. Usually the node port is closed to the bridge addresses — the commands are in «Connection settings» of the point.',
                'Клиенты этих мостов уходят на остальные серверы, а без рабочих — не подключатся. Обычно порт ноды закрыт для адресов моста — команды в «Настройках подключения» точки.',
            )
          : tl(
                'Clients of these rentals go to the backup exit; with no working exit they cannot connect. Whether the node port is reachable from the point — «Check from the point» on the BS Checker page.',
                'Клиенты этих аренд уходят на резервный выход, а без рабочих — не подключатся. Доступен ли порт ноды с точки — «Проверить с точки» на странице BS Checker.',
            );
    return [
        `${up ? '🟢' : '🔴'} <b>${esc(title)}</b>`,
        '',
        blocks.join('\n\n'),
        ...(advice ? ['', `<i>${esc(advice)}</i>`] : []),
    ].join('\n');
}
