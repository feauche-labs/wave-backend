import { normalize } from './wave-kb-search';

/**
 * Wave: «О вашей панели» — закреплённая статья базы знаний (как «Правила парка» в nodeservice). Пишет владелец,
 * ассистент читает её в начале каждой беседы и дописывает в последний раздел то, что запомнил с ваших слов.
 */

export const ABOUT_TITLE = { en: 'About your panel', ru: 'О вашей панели' };

/** Раздел, куда ассистент дописывает запомненное. */
export const REMEMBERED_HEADING = {
    en: '## Remembered by the assistant from your words',
    ru: '## Запомнил ассистент с ваших слов',
};

/** Сколько знаков статьи идёт в каждую беседу; дальше — по поиску. */
export const ABOUT_PROMPT_MAX = 4000;

const TEMPLATE = {
    en: `> Write here what the assistant must always take into account: it reads this article at the start of every conversation. Short and to the point. It does not see empty sections.

## Important nodes
_Which nodes must not go down and why. For example: «Moscow-1 is the main entry for mobile users, do not restart it during the day»._

## Whitelist servers (BS)
_Which nodes work as whitelist servers and for which operators. For example: «Moscow-2 — MTS and Beeline»._

## What you call the nodes
_Your own names and abbreviations. For example: «Dacha is Germany-1»._

## When nodes may be restarted
_When nodes may be restarted or changed, how much downtime is acceptable._

## What must not be changed without agreement
_For example: node ports, configuration profiles, hosts._

${REMEMBERED_HEADING.en}
`,
    ru: `> Пишите сюда то, что ассистент должен учитывать всегда: он читает эту статью в начале каждой беседы. Коротко и по делу. Пустые разделы он не видит.

## Важные ноды
_Какие ноды нельзя ронять и почему. Например: «Москва-1 — главный вход для мобильных, днём не перезапускать»._

## Серверы белого списка (БС)
_Какие ноды работают как серверы белого списка и для каких операторов. Например: «Москва-2 — МТС и Билайн»._

## Как вы называете ноды
_Свои названия и сокращения. Например: «Дача — это Германия-1»._

## Когда можно перезапускать
_Когда можно перезапускать и менять ноды, сколько простоя допустимо._

## Что нельзя менять без согласования
_Например: порты нод, профили конфигурации, хосты._

${REMEMBERED_HEADING.ru}
`,
};

export const aboutTemplate = (language: 'en' | 'ru'): string => TEMPLATE[language];

const hintKey = (line: string) => normalize(line.trim().replace(/\s+/g, ' '));

/** Строки-подсказки образца (вступление и курсив под заголовками) на обоих языках — их ассистенту не показываем. */
const TEMPLATE_HINTS = new Set(
    [...TEMPLATE.en.split('\n'), ...TEMPLATE.ru.split('\n')]
        .filter((line) => /^(_.+_|>.*)$/.test(line.trim()))
        .map(hintKey),
);

/** Текст «О вашей панели» для ассистента: без подсказок образца и пустых разделов; null — пока ничего не написано. */
export function aboutForPrompt(content: string): null | string {
    const out: string[] = [];
    let heading: null | string = null;
    for (const raw of content.replace(/\r/g, '').split('\n')) {
        const line = raw.trimEnd();
        const trimmed = line.trim();
        if (!trimmed || TEMPLATE_HINTS.has(hintKey(trimmed))) continue;
        if (/^#{1,3}\s/.test(trimmed)) {
            heading = trimmed;
            continue;
        }
        if (heading) {
            out.push(heading);
            heading = null;
        }
        out.push(line);
    }
    if (!out.length) return null;
    const text = out.join('\n');
    return text.length > ABOUT_PROMPT_MAX
        ? `${text.slice(0, ABOUT_PROMPT_MAX)}\n… (дальше обрезано — полный текст: read_article «О вашей панели»)`
        : text;
}

/** Строка запомненного без маркера и даты — для сравнения. */
export const rememberedKey = (line: string): string =>
    normalize(
        line
            .trim()
            .replace(/^[-*]\s+/, '')
            .replace(/\s+_[^_]*_\s*$/, '')
            .replace(/\s+/g, ' ')
            .replace(/[.\s]+$/, ''),
    );

const isRememberedHeading = (line: string) =>
    [REMEMBERED_HEADING.en, REMEMBERED_HEADING.ru].some(
        (heading) => hintKey(line) === hintKey(heading),
    );

/**
 * Дописать строку в раздел «Запомнил ассистент…» (раздела нет — появится в конце). replace — строка, которую
 * заменить (по совпадению текста), если ассистент поправляет себя.
 */
export function withRemembered(
    content: string,
    line: string,
    language: 'en' | 'ru',
    replace?: null | string,
): { content: string; changed: boolean } {
    const lines = content.replace(/\r/g, '').split('\n');
    const key = rememberedKey(line);
    if (replace) {
        const target = rememberedKey(replace);
        const at = target
            ? lines.findIndex(
                  (item) => /^\s*[-*]\s+/.test(item) && rememberedKey(item).includes(target),
              )
            : -1;
        if (at !== -1) {
            lines[at] = line;
            return { content: lines.join('\n'), changed: true };
        }
    }
    if (lines.some((item) => /^\s*[-*]\s+/.test(item) && rememberedKey(item) === key))
        return { content, changed: false };
    const headingAt = lines.findIndex(isRememberedHeading);
    if (headingAt === -1) {
        const base = content.replace(/\s+$/, '');
        return {
            content: `${base}${base ? '\n\n' : ''}${REMEMBERED_HEADING[language]}\n\n${line}\n`,
            changed: true,
        };
    }
    // Конец раздела — следующий заголовок или конец текста; новая строка — после последней непустой строки раздела.
    let end = lines.findIndex((item, index) => index > headingAt && /^#{1,3}\s/.test(item.trim()));
    if (end === -1) end = lines.length;
    let insertAt = end;
    while (insertAt > headingAt + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
    const before = lines.slice(0, insertAt);
    if (insertAt === headingAt + 1) before.push('');
    const after = lines.slice(insertAt);
    return {
        content: [...before, line, ...(after.length && after[0].trim() ? [''] : []), ...after]
            .join('\n')
            .replace(/\n{3,}/g, '\n\n'),
        changed: true,
    };
}

/** Убрать запомненную строку (по тексту); false — такой строки уже нет. */
export function withoutRemembered(
    content: string,
    text: string,
): { content: string; removed: boolean } {
    const key = rememberedKey(text);
    const lines = content.replace(/\r/g, '').split('\n');
    const at = lines.findIndex((item) => /^\s*[-*]\s+/.test(item) && rememberedKey(item) === key);
    if (at === -1) return { content, removed: false };
    lines.splice(at, 1);
    return { content: lines.join('\n').replace(/\n{3,}/g, '\n\n'), removed: true };
}
