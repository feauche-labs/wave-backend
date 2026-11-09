/**
 * Wave: поиск по базе знаний без сложного индекса — статей и слов немного (сотни), всё ищется в памяти. Слова
 * сравниваются по началу (русские окончания: «ноды» найдёт «нода»), «ё» = «е», регистр не важен.
 */

export const normalize = (value: string): string => value.toLowerCase().replaceAll('ё', 'е');

/** Слова текста: буквы и цифры, без знаков. */
export const wordsOf = (value: string): string[] =>
    normalize(value)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);

/** Основа слова: без двух последних букв (но не короче трёх) — чтобы совпадали разные окончания: «ноды», «нодой». */
export const stemOf = (word: string): string =>
    word.length <= 3 ? word : word.slice(0, Math.max(3, word.length - 2));

/** Слова, по которым не ищут: служебные и самые частые в вопросах. */
const STOP = new Set(
    (
        'и в во на не что как это так по за из от до для или но а же ли то бы ну вы мы он она они их его ее мне ' +
        'меня мой моя мои наш ваш вас нам вам нас есть был была было были будет быть можно нужно надо ' +
        'почему зачем когда где куда какой какая какие каких сколько чем кто все всё весь вся еще уже очень ' +
        'сейчас тут там здесь да нет при про под над без через после перед между если чтобы только ' +
        'the a an and or of to in on for is are was it this that what how why with'
    ).split(' '),
);

/** Значимые слова вопроса — без служебных, без повторов. */
export const queryWords = (value: string): string[] => [
    ...new Set(wordsOf(value).filter((word) => word.length >= 2 && !STOP.has(word))),
];

const startsAny = (words: string[], stem: string): boolean =>
    words.some((word) => word.startsWith(stem));

export interface IKbSearchable {
    content: string;
    tags: string[];
    title: string;
}

/**
 * Насколько статья подходит под слова запроса: совпадение в заголовке весит больше, чем в тегах и тексте.
 * every — все слова должны найтись (поиск в списке); иначе считается, сколько нашлось (подсказка ассистенту).
 */
export function articleScore(article: IKbSearchable, words: string[], every: boolean): number {
    if (!words.length) return 0;
    const title = wordsOf(article.title);
    const tags = wordsOf(article.tags.join(' '));
    const text = wordsOf(article.content);
    let score = 0;
    let found = 0;
    for (const word of words) {
        const stem = stemOf(word);
        const inTitle = startsAny(title, stem);
        const inTags = startsAny(tags, stem);
        const inText = startsAny(text, stem);
        if (!inTitle && !inTags && !inText) {
            if (every) return 0;
            continue;
        }
        found += 1;
        score += (inTitle ? 3 : 0) + (inTags ? 2 : 0) + (inText ? 1 : 0);
    }
    return found ? score + found * 2 : 0;
}

/** Кусок текста вокруг первого совпадения — для выдачи ассистенту. */
export function snippetOf(content: string, words: string[], size = 600): string {
    const plain = content.replace(/\s+/g, ' ').trim();
    if (plain.length <= size) return plain;
    const lower = normalize(plain);
    let at = -1;
    for (const word of words) {
        const index = lower.indexOf(stemOf(word));
        if (index !== -1 && (at === -1 || index < at)) at = index;
    }
    const from = Math.max(0, Math.min(at === -1 ? 0 : at - 120, plain.length - size));
    return `${from > 0 ? '…' : ''}${plain.slice(from, from + size)}${from + size < plain.length ? '…' : ''}`;
}

/** Кусок для списка статей: первые обычные строки — без заголовков, таблиц, команд и пометок блоков. */
export function excerptOf(content: string, size = 160): string {
    return content
        .replace(/```[\s\S]*?```/g, '\n')
        .split('\n')
        .filter((line) => !/^\s*(#|\||> \[!|---|_.*_\s*$)/.test(line))
        .join(' ')
        .replace(/[*_`>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, size);
}

export interface IKbTermLike {
    aliases: string[];
    title: string;
}

/** Как слово можно встретить в тексте: заголовок без скобок, то, что в скобках, и другие названия. */
export function termPhrases(term: IKbTermLike): string[] {
    const inside = [...term.title.matchAll(/\(([^)]+)\)/g)].map((match) => match[1]);
    const outside = term.title.replace(/\([^)]*\)/g, ' ');
    return [...new Set([outside, ...inside, ...term.aliases].map((item) => item.trim()))].filter(
        (item) => wordsOf(item).length > 0,
    );
}

/** Ключ для сравнения слов словаря: «Белые списки (БС)» и «белые  списки» — одно и то же. */
export const termKey = (value: string): string => wordsOf(value).join(' ');

/** Сокращение («БС», «DNS», «ТСПУ») или короткое слово — сравнивается целиком, без окончаний. */
const isExact = (word: string): boolean => word.length <= 3 || /^[\p{Lu}\p{N}-]+$/u.test(word);

/**
 * Встречается ли фраза в тексте целыми словами. Сокращения и короткие слова — точно, остальные — по основе
 * («белых списках» найдёт «белые списки»). textWords — слова текста после normalize.
 */
export function phraseIn(textWords: string[], phrase: string): boolean {
    const words = phrase.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (!words.length || words.length > textWords.length) return false;
    const match = (word: string, target: string) =>
        isExact(word) ? target === normalize(word) : target.startsWith(stemOf(normalize(word)));
    for (let index = 0; index + words.length <= textWords.length; index += 1)
        if (words.every((word, offset) => match(word, textWords[index + offset]))) return true;
    return false;
}

/** Сокращение или несколько слов — такие совпадения важнее одиночных общих слов. */
export const isDistinctive = (phrase: string): boolean =>
    wordsOf(phrase).length > 1 || /^[\p{Lu}\p{N}-]{2,6}$/u.test(phrase.trim());
