import { tl } from './wave-language';
import { withPremiumEmoji } from './wave-telegram-emoji';

/**
 * Wave: «расширенное оформление» Telegram (sendRichMessage, Bot API 10.1+) — вид «карточка с таблицей».
 * Берём уже готовое сообщение Wave (HTML для sendMessage) и раскладываем его на блоки Rich HTML:
 *   первая строка → заголовок, «<b>Подпись:</b> значение» → таблица, проверки портов → таблица «Проверка / Результат»,
 *   последняя строка курсивом → подпись внизу, остальное — абзацы. Так все виды сообщений получают новый вид
 *   без отдельной сборки для каждого, а обычный HTML остаётся запасным путём.
 */

const LABEL_ROW = /^<b>([^<]{1,80}?):<\/b>\s*(.*)$/;
// «Порт 443 — Россия 0 из 3 · другие страны 3 из 3 · отчёт» (и по-английски)
const PORT_ROW =
    /^(.+?) — (?:Россия|Russia) (\d+) (?:из|of) (\d+) · (?:другие страны|other countries) (\d+) (?:из|of) (\d+)(?: · (<a href="[^"]*">[^<]*<\/a>))?$/;
const SSH_ROW = /^SSH \((\d+)\):\s*(.+)$/;
const FOOTER = /^<i>(.*)<\/i>$/;

type TRow = [string, string];
type TPart = { kind: 'checks' | 'pairs'; rows: TRow[] } | { kind: 'html'; html: string };

/** Сообщение Wave (HTML для sendMessage) → Rich HTML с таблицами и премиум-смайликами. */
export function toRichHtml(text: string): string {
    const lines = text.split('\n').map((line) => line.trim());
    const out: string[] = [];
    const parts: TPart[] = [];
    const links: string[] = [];
    const notes: string[] = [];
    let title = '';
    let footer = '';
    let provider = '';

    const push = (kind: 'checks' | 'pairs', row: TRow) => {
        const last = parts[parts.length - 1];
        if (last && last.kind === kind) last.rows.push(row);
        else parts.push({ kind, rows: [row] });
    };

    lines.forEach((line, index) => {
        if (!line) return;
        if (!title) {
            title = line;
            return;
        }
        const isLast = lines.slice(index + 1).every((rest) => !rest);
        const foot = FOOTER.exec(line);
        if (foot && isLast) {
            footer = foot[1];
            return;
        }
        const port = PORT_ROW.exec(line);
        if (port) {
            const [, label, ruOk, ruTotal, outOk, outTotal, link] = port;
            push('checks', [
                `${label} ${tl('from Russia', 'из России')}`,
                `${ruOk} ${tl('of', 'из')} ${ruTotal}`,
            ]);
            push('checks', [
                `${label} ${tl('from other countries', 'из других стран')}`,
                `${outOk} ${tl('of', 'из')} ${outTotal}`,
            ]);
            if (link) links.push(link);
            return;
        }
        const ssh = SSH_ROW.exec(line);
        if (ssh) {
            // «тоже не отвечает — сервер, похоже, выключен»: в ячейку — итог, пояснение — строкой под таблицей.
            const [result, ...why] = ssh[2].split(' — ');
            push('checks', [`SSH (${ssh[1]})`, result]);
            if (why.length) {
                const note = why.join(' — ');
                notes.push(`⚠️ <b>${note.charAt(0).toUpperCase()}${note.slice(1)}</b>`);
            }
            return;
        }
        const pair = LABEL_ROW.exec(line);
        if (pair) {
            // Провайдер — в подпись внизу, как в образце: таблица остаётся для того, что важно.
            if (/^(Provider|Провайдер)$/.test(pair[1]) && !provider)
                provider = `${pair[1]}: ${pair[2]}`;
            else push('pairs', [pair[1], pair[2]]);
            return;
        }
        parts.push({ kind: 'html', html: line });
    });

    // Итог проверки («🔴 Порт не отвечает нигде») — под таблицей проверок, как в образце.
    for (let i = 0; i < parts.length - 1; i++) {
        const a = parts[i];
        const b = parts[i + 1];
        if (
            a.kind === 'html' &&
            b.kind === 'checks' &&
            /^\p{Extended_Pictographic}/u.test(a.html)
        ) {
            parts[i] = b;
            parts[i + 1] = a;
            i++;
        }
    }
    if (title) out.push(`<h3>${title.replace(/^<b>(.*)<\/b>$/, '$1').replace(/<\/?b>/g, '')}</h3>`);
    for (const part of parts) {
        if (part.kind === 'html') {
            out.push(`<p>${part.html}</p>`);
        } else if (part.kind === 'checks') {
            out.push(
                `<table bordered striped><tr><th>${tl('Check', 'Проверка')}</th><th align="center">${tl('Result', 'Результат')}</th></tr>${part.rows
                    .map(([a, b]) => `<tr><td>${a}</td><td align="center">${b}</td></tr>`)
                    .join('')}</table>`,
            );
        } else {
            out.push(
                `<table bordered striped>${part.rows
                    .map(([a, b]) => `<tr><td><b>${a}</b></td><td>${b}</td></tr>`)
                    .join('')}</table>`,
            );
        }
    }
    for (const note of notes) out.push(`<p>${note}</p>`);
    if (links.length) out.push(`<p>🔗 ${links.join(' · ')}</p>`);
    const foot = [provider, footer].filter(Boolean).join(' · ');
    if (foot) out.push(`<footer>${foot}</footer>`);
    return withPremiumEmoji(out.join(''));
}

/** Образец для кнопки «Отправить» в настройках — тот же переводчик на сообщении о сбое ноды. */
export function richSampleText(): string {
    return [
        `🔴 <b>${tl('Port is not responding', 'Порт не отвечает')}</b>`,
        `<b>${tl('Example node', 'Пример ноды')}</b> · <code>203.0.113.10:443</code>`,
        '',
        `<b>${tl('Provider', 'Провайдер')}:</b> ${tl('example', 'пример')}`,
        `🔴 <b>${tl('Port is not responding anywhere', 'Порт не отвечает нигде')}</b>`,
        `${tl('Port', 'Порт')} 443 — ${tl('Russia', 'Россия')} 0 ${tl('of', 'из')} 3 · ${tl('other countries', 'другие страны')} 0 ${tl('of', 'из')} 3`,
        `SSH (22): ${tl('not responding either — the server looks switched off', 'тоже не отвечает — сервер, похоже, выключен')}`,
        '',
        `<i>${tl('Sample of rich formatting — Wave notifications will look like this', 'Образец расширенного оформления — так будут выглядеть уведомления Wave')}</i>`,
    ].join('\n');
}

/** Отказ Telegram именно от нового вида (метод неизвестен, разметка не принята) — тогда шлём обычным сообщением. */
export function isRichRefusal(status: number | undefined, description: string): boolean {
    if (status === 404) return true;
    if (status !== 400) return false;
    return !/chat not found|bot was blocked|not enough rights|message thread not found|message to edit not found|message is not modified/i.test(
        description,
    );
}
