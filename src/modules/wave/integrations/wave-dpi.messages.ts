import { tl } from '../wave-language';
import { IDpiPoint } from './wave-dpi.logic';

/** Wave: сообщение в Telegram об итоге проверки DPI Checker — раздел «Интеграции» в настройках уведомлений. */

const esc = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const COUNTRY: Record<string, () => string> = {
    russia: () => tl('Russia', 'Россия'),
    china: () => tl('China', 'Китай'),
    iran: () => tl('Iran', 'Иран'),
    turkmenistan: () => tl('Turkmenistan', 'Туркменистан'),
};

const ICON = { good: '🟢', warn: '🟠', bad: '🔴', none: '⚪️' } as const;

export function dpiResultMessage(data: {
    cost: null | number;
    location: string;
    mode: string;
    nodeName: null | string;
    points: IDpiPoint[];
    source: string;
    verdict: { level: 'bad' | 'good' | 'none' | 'warn'; text: string };
}): string {
    const mode = data.mode === 'vpn' ? tl('by VLESS key', 'по ключу VLESS') : tl('by IP', 'по IP');
    const where = (COUNTRY[data.location] ?? (() => data.location))();
    // Не открывшиеся точки — до пяти, с причиной: по ним видно, где именно режут.
    const failed = data.points.filter((point) => point.state === 'fail').slice(0, 5);
    return [
        `${ICON[data.verdict.level]} <b>${esc(tl('DPI Checker result', 'Итог DPI Checker'))}</b>`,
        `<b>${esc(data.nodeName ?? '—')}</b> · ${esc(mode)} · ${esc(where)}`,
        '',
        esc(data.verdict.text[0].toUpperCase() + data.verdict.text.slice(1)),
        ...failed.map(
            (point) =>
                `• ${esc(point.location)} — ${esc(point.reason ?? tl('does not open', 'не открывается'))}`,
        ),
        '',
        `<i>${esc(
            [
                data.source === 'schedule'
                    ? tl('On schedule', 'По расписанию')
                    : tl('Started manually', 'Запущена вручную'),
                data.cost !== null ? `$${data.cost}` : null,
            ]
                .filter(Boolean)
                .join(' · '),
        )}</i>`,
    ].join('\n');
}
