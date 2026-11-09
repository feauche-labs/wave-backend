/**
 * Wave: страница сайта → Markdown для ассистента. Свой разбор HTML без библиотек — его хватает для статей и
 * документации (VitePress, Docusaurus, MkDocs, GitHub): основной текст берётся из article/main, меню, подвалы и
 * кнопки отбрасываются, цветные блоки сайтов становятся «> [!TIP]» и т. п., как в базе знаний. Ссылки собираются со
 * всей страницы, с меню тоже — по ним ассистент ходит по разделам документации.
 */

interface IElement {
    tag: string;
    attrs: Record<string, string>;
    children: TNode[];
    parent: IElement | null;
}
type TNode = IElement | string;

export interface IWebLink {
    url: string;
    text: string;
}

export interface IWebParsed {
    title: null | string;
    lang: null | string;
    markdown: string;
    /** Ссылки из самого текста. */
    inline: string[];
    /** Остальные ссылки страницы (меню, оглавление сайта), свои сайта — первыми. */
    links: IWebLink[];
    /** Страница собирается скриптами в браузере — в HTML почти нет текста. */
    scripted: boolean;
}

/** Глубже не вкладываем: защита от страниц с тысячами вложенных блоков. */
const MAX_DEPTH = 400;

const VOID = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
]);
/** Содержимое — не разметка: читаем как есть до закрывающего тега. */
const RAW = new Set([
    'iframe',
    'noembed',
    'noframes',
    'noscript',
    'script',
    'style',
    'template',
    'textarea',
    'title',
    'xmp',
]);
const BLOCK = new Set([
    'address',
    'article',
    'aside',
    'blockquote',
    'body',
    'caption',
    'center',
    'dd',
    'details',
    'dialog',
    'div',
    'dl',
    'dt',
    'fieldset',
    'figcaption',
    'figure',
    'footer',
    'form',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'hgroup',
    'hr',
    'html',
    'li',
    'main',
    'menu',
    'nav',
    'ol',
    'p',
    'pre',
    'section',
    'summary',
    'table',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
    'ul',
]);
/** Открытие этих тегов закрывает незакрытый <p>, как в браузере. */
const CLOSES_P = new Set([
    'address',
    'article',
    'aside',
    'blockquote',
    'details',
    'div',
    'dl',
    'fieldset',
    'figcaption',
    'figure',
    'footer',
    'form',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'hgroup',
    'hr',
    'main',
    'menu',
    'nav',
    'ol',
    'p',
    'pre',
    'section',
    'table',
    'ul',
]);
/** Не текст статьи: меню, формы, кнопки, медиа. */
const SKIP_TAGS = new Set([
    'aside',
    'audio',
    'button',
    'canvas',
    'dialog',
    'embed',
    'footer',
    'form',
    'head',
    'iframe',
    'input',
    'link',
    'map',
    'menu',
    'meta',
    'nav',
    'noscript',
    'object',
    'script',
    'select',
    'source',
    'style',
    'svg',
    'template',
    'textarea',
    'track',
    'video',
]);
/** Служебные куски сайтов документации: номера строк кода, «изменить страницу», хлебные крошки… */
const SKIP_CLASSES = new Set([
    'breadcrumbs',
    'clipboard-copy',
    'copy-code-button',
    'edit-link',
    'line-numbers-wrapper',
    'lineno',
    'linenos',
    'md-footer',
    'md-source-file',
    'pagination-nav',
    'prev-next',
    'theme-doc-breadcrumbs',
    'theme-doc-footer',
    'theme-doc-toc-mobile',
    'theme-edit-this-page',
    'theme-last-updated',
    'vp-contributors',
    'VPDocFooter',
]);
/** Значки-якоря у заголовков (у Docusaurus класс anchor — у самого заголовка, его не трогаем). */
const SKIP_LINK_CLASSES = new Set(['anchor', 'hash-link', 'header-anchor', 'headerlink']);
/** Текст только для экранных дикторов — в том числе с хвостом от сборщика: visuallyHidden__TIbnmb. */
const HIDDEN_CLASS = /visually-?hidden|sr-only|screen-reader|skip-?link|skip-to-content|^md-skip$/i;
const SITE_HEADER = /header|nav|banner|topbar/i;

const ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ensp: ' ',
    emsp: ' ',
    thinsp: ' ',
    shy: '',
    zwj: '',
    zwnj: '',
    lrm: '',
    rlm: '',
    ndash: '–',
    mdash: '—',
    minus: '−',
    hellip: '…',
    laquo: '«',
    raquo: '»',
    lsaquo: '‹',
    rsaquo: '›',
    ldquo: '“',
    rdquo: '”',
    bdquo: '„',
    lsquo: '‘',
    rsquo: '’',
    sbquo: '‚',
    bull: '•',
    middot: '·',
    copy: '©',
    reg: '®',
    trade: '™',
    deg: '°',
    plusmn: '±',
    times: '×',
    divide: '÷',
    le: '≤',
    ge: '≥',
    ne: '≠',
    asymp: '≈',
    infin: '∞',
    larr: '←',
    rarr: '→',
    uarr: '↑',
    darr: '↓',
    harr: '↔',
    lArr: '⇐',
    rArr: '⇒',
    hArr: '⇔',
    euro: '€',
    pound: '£',
    yen: '¥',
    cent: '¢',
    sect: '§',
    para: '¶',
    micro: 'µ',
    frac12: '½',
    frac14: '¼',
    frac34: '¾',
    sup2: '²',
    sup3: '³',
    prime: '′',
    Prime: '″',
    dagger: '†',
    Dagger: '‡',
    permil: '‰',
    check: '✓',
    cross: '✗',
    excl: '!',
    num: '#',
    dollar: '$',
    percnt: '%',
    lpar: '(',
    rpar: ')',
    ast: '*',
    plus: '+',
    comma: ',',
    period: '.',
    sol: '/',
    colon: ':',
    semi: ';',
    equals: '=',
    quest: '?',
    commat: '@',
    lsqb: '[',
    rsqb: ']',
    bsol: '\\',
    lowbar: '_',
    lcub: '{',
    rcub: '}',
    verbar: '|',
    vert: '|',
    grave: '`',
    Hat: '^',
    tilde: '˜',
    circ: 'ˆ',
    Tab: '\t',
    NewLine: '\n',
};

const ZERO_WIDTH = /[​-‍⁠﻿­]/g;

export function decodeEntities(text: string): string {
    if (!text.includes('&')) return text;
    return text.replace(
        /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g,
        (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
            if (dec || hex) {
                const code = dec ? Number(dec) : parseInt(hex!, 16);
                if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
                return String.fromCodePoint(code);
            }
            const key = name!;
            return Object.hasOwn(ENTITIES, key)
                ? ENTITIES[key]!
                : Object.hasOwn(ENTITIES, key.toLowerCase())
                  ? ENTITIES[key.toLowerCase()]!
                  : whole;
        },
    );
}

// ── Разбор HTML в дерево ──

const TOKEN =
    /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>|<\?[^>]*>|<\/([a-zA-Z][\w:-]*)[^>]*>|<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function attrsOf(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const match of raw.matchAll(ATTR)) {
        const name = match[1]!.toLowerCase();
        if (!Object.hasOwn(out, name))
            out[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
    }
    return out;
}

/** Ближайший открытый элемент из tags, не выходя за элементы из stop. */
function openOf(from: IElement, tags: Set<string>, stop: Set<string>): IElement | null {
    for (let el: IElement | null = from; el && el.tag !== '#root'; el = el.parent) {
        if (tags.has(el.tag)) return el;
        if (stop.has(el.tag)) return null;
    }
    return null;
}

const P_ONLY = new Set(['p']);
const P_SCOPE = new Set([...BLOCK].filter((tag) => tag !== 'p'));
const LI = new Set(['li']);
const LISTS = new Set(['ol', 'ul', 'menu']);
const DT_DD = new Set(['dt', 'dd']);
const DL = new Set(['dl']);
const TR = new Set(['tr']);
const CELLS = new Set(['td', 'th']);
const TABLE = new Set(['table']);
const TABLE_PARTS = new Set(['thead', 'tbody', 'tfoot']);
const ROW_SCOPE = new Set(['table', 'thead', 'tbody', 'tfoot']);
const CELL_SCOPE = new Set(['tr', 'table']);

interface IParsedDocument {
    root: IElement;
    scripts: number;
}

function parseDocument(html: string): IParsedDocument {
    const root: IElement = { tag: '#root', attrs: {}, children: [], parent: null };
    let current = root;
    let depth = 0;
    let scripts = 0;
    let last = 0;

    const pushText = (value: string) => {
        if (value) current.children.push(value);
    };
    const closeTo = (el: IElement) => {
        for (let walk: IElement | null = current; walk && walk !== el; walk = walk.parent)
            depth -= 1;
        depth -= 1;
        current = el.parent ?? root;
    };
    const close = (tag: string) => {
        for (let el: IElement | null = current; el && el !== root; el = el.parent) {
            if (el.tag === tag) {
                closeTo(el);
                return;
            }
        }
    };
    const closeImplied = (tag: string) => {
        const implied =
            (CLOSES_P.has(tag) && openOf(current, P_ONLY, P_SCOPE)) ||
            (tag === 'li' && openOf(current, LI, LISTS)) ||
            ((tag === 'dt' || tag === 'dd') && openOf(current, DT_DD, DL)) ||
            (tag === 'tr' && openOf(current, TR, ROW_SCOPE)) ||
            ((tag === 'td' || tag === 'th') && openOf(current, CELLS, CELL_SCOPE)) ||
            (TABLE_PARTS.has(tag) && openOf(current, TABLE_PARTS, TABLE)) ||
            null;
        if (implied) closeTo(implied);
    };

    TOKEN.lastIndex = 0;
    for (let match = TOKEN.exec(html); match; match = TOKEN.exec(html)) {
        pushText(html.slice(last, match.index));
        last = TOKEN.lastIndex;
        const [whole, closing, opening, rawAttrs = ''] = match;
        if (closing) {
            close(closing.toLowerCase());
            continue;
        }
        if (!opening) continue; // комментарий, doctype
        const tag = opening.toLowerCase();
        closeImplied(tag);
        const el: IElement = { tag, attrs: attrsOf(rawAttrs), children: [], parent: current };
        current.children.push(el);
        if (RAW.has(tag)) {
            if (tag === 'script') scripts += 1;
            const closer = new RegExp(`</${tag}[^>]*>`, 'gi');
            closer.lastIndex = last;
            const end = closer.exec(html);
            if (tag === 'title') el.children.push(html.slice(last, end ? end.index : html.length));
            last = end ? closer.lastIndex : html.length;
            TOKEN.lastIndex = last;
            continue;
        }
        if (VOID.has(tag) || whole.endsWith('/>') || depth >= MAX_DEPTH) continue;
        current = el;
        depth += 1;
    }
    pushText(html.slice(last));
    return { root, scripts };
}

// ── Поиск по дереву ──

const isElement = (node: TNode): node is IElement => typeof node !== 'string';

const classesOf = (el: IElement): string[] => (el.attrs.class ?? '').split(/\s+/).filter(Boolean);

/** Все подходящие элементы в порядке документа. */
function findAll(from: IElement, test: (el: IElement) => boolean, first = false): IElement[] {
    const out: IElement[] = [];
    const stack: IElement[] = [from];
    while (stack.length) {
        const el = stack.pop()!;
        if (test(el)) {
            out.push(el);
            if (first) break;
        }
        for (let index = el.children.length - 1; index >= 0; index -= 1) {
            const child = el.children[index]!;
            if (isElement(child)) stack.push(child);
        }
    }
    return out;
}

const findFirst = (from: IElement, test: (el: IElement) => boolean): IElement | null =>
    findAll(from, test, true)[0] ?? null;

function skipped(el: IElement): boolean {
    if (SKIP_TAGS.has(el.tag)) return true;
    const attrs = el.attrs;
    if (attrs['aria-hidden'] === 'true' || Object.hasOwn(attrs, 'hidden')) return true;
    if (attrs.style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style)) return true;
    const classes = classesOf(el);
    // VitePress: подпись языка над блоком кода.
    if (el.tag === 'span' && classes.includes('lang')) return true;
    if (el.tag === 'a' && classes.some((name) => SKIP_LINK_CLASSES.has(name))) return true;
    // Шапка сайта (у шапки статьи — заголовка внутри article — классов обычно нет).
    if (
        el.tag === 'header' &&
        (attrs.role === 'banner' || classes.some((name) => SITE_HEADER.test(name)))
    )
        return true;
    return classes.some((name) => SKIP_CLASSES.has(name) || HIDDEN_CLASS.test(name));
}

const textLengths = new WeakMap<IElement, number>();
function textLength(el: IElement): number {
    const known = textLengths.get(el);
    if (known !== undefined) return known;
    let total = 0;
    for (const child of el.children) {
        if (typeof child === 'string') total += child.trim().length;
        else if (!skipped(child)) total += textLength(child);
    }
    textLengths.set(el, total);
    return total;
}

const blockish = new WeakMap<IElement, boolean>();
/** Блок: блочный тег или строчный, внутри которого блоки (карточка-ссылка, span с div внутри). */
function isBlock(el: IElement): boolean {
    if (BLOCK.has(el.tag)) return true;
    let known = blockish.get(el);
    if (known === undefined) {
        known = el.children.some((child) => isElement(child) && !skipped(child) && isBlock(child));
        blockish.set(el, known);
    }
    return known;
}

/** Основной текст: блок документации, статья, main — что найдётся первым и с текстом. */
function pickRoot(doc: IElement): IElement {
    const body = findFirst(doc, (el) => el.tag === 'body') ?? doc;
    const has = (el: IElement, name: string) => classesOf(el).includes(name);
    const priority: ((el: IElement) => boolean)[] = [
        (el) => has(el, 'vp-doc') || has(el, 'theme-doc-markdown') || has(el, 'md-content__inner'),
        (el) => has(el, 'markdown-body'),
        (el) => el.tag === 'article',
        (el) => el.tag === 'main' || el.attrs.role === 'main',
        (el) =>
            el.attrs.id === 'content' ||
            has(el, 'post-content') ||
            has(el, 'entry-content') ||
            has(el, 'article-content') ||
            has(el, 'content'),
    ];
    // Сначала — с заметным текстом; на страницах-оглавлениях текста мало, тогда хватит и немногого.
    for (const enough of [200, 40]) {
        for (const test of priority) {
            const found = findAll(
                body,
                (el) => test(el) && !skipped(el) && textLength(el) > enough,
            );
            if (found.length) return found.sort((a, b) => textLength(b) - textLength(a))[0]!;
        }
    }
    return body;
}

// ── Markdown ──

interface IRender {
    base: URL;
    /** Адрес страницы без якоря — ссылки на саму себя не нужны. */
    page: string;
    inline: Set<string>;
}

type TCallout = 'CAUTION' | 'IMPORTANT' | 'NOTE' | 'TIP' | 'WARNING';

const CALLOUT_KINDS: Record<string, TCallout> = {
    tip: 'TIP',
    hint: 'TIP',
    success: 'TIP',
    check: 'TIP',
    done: 'TIP',
    question: 'TIP',
    help: 'TIP',
    faq: 'TIP',
    warning: 'WARNING',
    attention: 'WARNING',
    caution: 'CAUTION',
    danger: 'CAUTION',
    error: 'CAUTION',
    failure: 'CAUTION',
    fail: 'CAUTION',
    missing: 'CAUTION',
    bug: 'CAUTION',
    important: 'IMPORTANT',
    note: 'NOTE',
    info: 'NOTE',
    abstract: 'NOTE',
    summary: 'NOTE',
    tldr: 'NOTE',
    quote: 'NOTE',
    cite: 'NOTE',
    example: 'NOTE',
    todo: 'NOTE',
    seealso: 'NOTE',
    secondary: 'NOTE',
};

/** Заголовки блоков, которые ничего не добавляют к самому виду блока. */
const PLAIN_CALLOUT_TITLES = new Set([
    'abstract',
    'bug',
    'caution',
    'danger',
    'details',
    'error',
    'example',
    'failure',
    'hint',
    'important',
    'info',
    'note',
    'notice',
    'question',
    'quote',
    'success',
    'summary',
    'tip',
    'warning',
    'важно',
    'внимание',
    'вопрос',
    'заметка',
    'инфо',
    'информация',
    'опасность',
    'осторожно',
    'ошибка',
    'подсказка',
    'предупреждение',
    'пример',
    'примечание',
    'совет',
    'цитата',
]);

function calloutOf(el: IElement): null | TCallout {
    const classes = classesOf(el);
    if (!classes.length) return null;
    const docusaurus = classes.find((name) => name.startsWith('theme-admonition-'));
    if (docusaurus) {
        // В Docusaurus «caution» — жёлтый блок, как наш WARNING.
        const kind = docusaurus.slice('theme-admonition-'.length);
        return kind === 'caution'
            ? 'WARNING'
            : Object.hasOwn(CALLOUT_KINDS, kind)
              ? CALLOUT_KINDS[kind]!
              : 'NOTE';
    }
    if (classes.includes('markdown-alert')) {
        const kind = classes
            .find((name) => name.startsWith('markdown-alert-'))
            ?.slice('markdown-alert-'.length);
        return kind && Object.hasOwn(CALLOUT_KINDS, kind) ? CALLOUT_KINDS[kind]! : 'NOTE';
    }
    if (classes.includes('custom-block') || classes.includes('admonition')) {
        const kind = classes.find((name) => Object.hasOwn(CALLOUT_KINDS, name));
        if (kind) return CALLOUT_KINDS[kind]!;
        return classes.includes('details') ? null : 'NOTE';
    }
    return null;
}

const isCalloutTitle = (el: IElement) =>
    classesOf(el).some(
        (name) =>
            name === 'custom-block-title' ||
            name === 'admonition-title' ||
            name === 'markdown-alert-title' ||
            name.startsWith('admonitionHeading'),
    );

const inlineText = (raw: string) =>
    decodeEntities(raw).replace(ZERO_WIDTH, '').replace(/\s+/g, ' ');

/** Строки абзаца без лишних пробелов и пустых строк по краям. */
const tidyInline = (text: string) =>
    text
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

/** Текст как есть (для кода): переносы строк сохраняются, <br> и строки-блоки — новая строка. */
function textOf(node: TNode): string {
    if (typeof node === 'string') return decodeEntities(node).replace(ZERO_WIDTH, '');
    if (node.tag === 'br') return '\n';
    if (skipped(node)) return '';
    let out = '';
    for (const child of node.children) {
        const part = textOf(child);
        out += part;
        if (
            isElement(child) &&
            (child.tag === 'div' ||
                child.tag === 'p' ||
                child.tag === 'tr' ||
                child.tag === 'li') &&
            part &&
            !part.endsWith('\n')
        )
            out += '\n';
    }
    return out;
}

function absoluteUrl(href: string | undefined, ctx: IRender): null | string {
    const value = href?.trim();
    if (
        !value ||
        value.startsWith('#') ||
        /^(?:javascript|mailto|tel|data|blob|about):/i.test(value)
    )
        return null;
    try {
        const url = new URL(value, ctx.base);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        url.hash = '';
        return url.href;
    } catch {
        return null;
    }
}

const codeSpan = (text: string) => (text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``);

function wrapInline(el: IElement, mark: string, ctx: IRender): string {
    const inner = el.children.map((child) => renderInline(child, ctx)).join('');
    const core = inner.trim();
    if (!core || core.includes('\n') || (core.startsWith(mark) && core.endsWith(mark)))
        return inner;
    const lead = /^\s*/.exec(inner)?.[0] ?? '';
    const trail = /\s*$/.exec(inner)?.[0] ?? '';
    return `${lead}${mark}${core}${mark}${trail}`;
}

function renderInline(node: TNode, ctx: IRender): string {
    if (typeof node === 'string') return inlineText(node);
    if (skipped(node)) return '';
    switch (node.tag) {
        case 'br':
            return '\n';
        case 'img':
        case 'picture':
            return '';
        case 'a': {
            const inner = node.children.map((child) => renderInline(child, ctx)).join('');
            const text = inner.replace(/\s+/g, ' ').trim();
            const url = absoluteUrl(node.attrs.href, ctx);
            if (!url || !text || url === ctx.page) return inner;
            ctx.inline.add(url);
            const href = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
            return text === url ? href : `[${text.replace(/[[\]]/g, '')}](${href})`;
        }
        case 'code':
        case 'kbd':
        case 'samp':
        case 'tt': {
            const text = textOf(node).replace(/\s+/g, ' ').trim();
            return text ? codeSpan(text) : '';
        }
        case 'pre': {
            const text = textOf(node).replace(/\s+/g, ' ').trim();
            return text ? ` ${codeSpan(text)} ` : '';
        }
        case 'strong':
        case 'b':
            return wrapInline(node, '**', ctx);
        case 'em':
        case 'i':
            return wrapInline(node, '_', ctx);
        case 's':
        case 'del':
        case 'strike':
            return wrapInline(node, '~~', ctx);
        default: {
            const inner = node.children.map((child) => renderInline(child, ctx)).join('');
            return BLOCK.has(node.tag) ? ` ${inner} ` : inner;
        }
    }
}

/** Дочерние узлы блоком: строчное собирается в абзацы, блоки — по своим правилам. */
function renderBlocks(el: IElement, ctx: IRender, tight = false, children = el.children): string {
    const out: string[] = [];
    let buffer = '';
    const flush = () => {
        const text = tidyInline(buffer);
        if (text) out.push(text);
        buffer = '';
    };
    for (const child of children) {
        if (typeof child === 'string') {
            buffer += inlineText(child);
            continue;
        }
        if (skipped(child)) continue;
        if (!isBlock(child)) {
            buffer += renderInline(child, ctx);
            continue;
        }
        flush();
        const block = renderBlock(child, ctx);
        if (block) out.push(block);
    }
    flush();
    return out.join(tight ? '\n' : '\n\n');
}

function codeLanguage(pre: IElement): string {
    const code = pre.children.find(
        (child): child is IElement => isElement(child) && child.tag === 'code',
    );
    const sources = [pre, pre.parent, pre.parent?.parent, code];
    for (const el of sources) {
        const data = el?.attrs['data-lang'] ?? el?.attrs['data-language'];
        if (data) return data.toLowerCase();
    }
    const classes = sources.map((el) => el?.attrs.class ?? '').join(' ');
    const lang = /(?:^|\s)(?:language|lang|highlight-source|highlight)-([\w+#.-]+)/
        .exec(classes)?.[1]
        ?.toLowerCase();
    return !lang || ['none', 'plaintext', 'text', 'txt'].includes(lang) ? '' : lang;
}

function renderPre(el: IElement): string {
    const code = textOf(el).replace(/^\n+/, '').replace(/\s+$/, '');
    if (!code.trim()) return '';
    const fence = code.includes('```') ? '~~~~' : '```';
    return `${fence}${codeLanguage(el)}\n${code}\n${fence}`;
}

function renderList(el: IElement, ctx: IRender): string {
    const ordered = el.tag === 'ol';
    let number = ordered ? Math.max(1, Number.parseInt(el.attrs.start ?? '1', 10) || 1) : 0;
    const items: string[] = [];
    for (const child of el.children) {
        if (!isElement(child) || child.tag !== 'li' || skipped(child)) continue;
        const marker = ordered ? `${number++}. ` : '- ';
        const body = renderBlocks(child, ctx, true).trim();
        if (!body) continue;
        const [first, ...rest] = body.split('\n');
        const pad = ' '.repeat(marker.length);
        items.push(
            marker + first + rest.map((line) => `\n${line.trim() ? pad + line : ''}`).join(''),
        );
    }
    return items.join('\n');
}

const quoted = (text: string) =>
    text
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');

function cellText(cell: IElement, ctx: IRender): string {
    return tidyInline(renderInline(cell, ctx)).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim();
}

function renderTable(el: IElement, ctx: IRender): string {
    const rows: { cells: string[]; head: boolean }[] = [];
    const visit = (node: IElement, inHead: boolean) => {
        for (const child of node.children) {
            if (!isElement(child) || skipped(child)) continue;
            if (child.tag === 'tr') {
                const cells = child.children.filter(
                    (cell): cell is IElement =>
                        isElement(cell) &&
                        (cell.tag === 'td' || cell.tag === 'th') &&
                        !skipped(cell),
                );
                if (cells.length)
                    rows.push({
                        cells: cells.map((cell) => cellText(cell, ctx)),
                        head: inHead || cells.every((cell) => cell.tag === 'th'),
                    });
            } else if (TABLE_PARTS.has(child.tag)) visit(child, child.tag === 'thead');
        }
    };
    visit(el, false);
    if (!rows.length) return '';
    const width = Math.max(...rows.map((row) => row.cells.length));
    // Таблица в одну колонку — это вёрстка, а не таблица: просто строки.
    if (width === 1)
        return rows
            .map((row) => row.cells[0])
            .filter(Boolean)
            .join('\n');
    const header = rows[0]!.head ? rows[0]! : null;
    const body = header ? rows.slice(1) : rows;
    const line = (cells: string[]) =>
        `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`;
    return [
        line(header ? header.cells : []),
        `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
        ...body.map((row) => line(row.cells)),
    ].join('\n');
}

function renderDefinitions(el: IElement, ctx: IRender): string {
    const out: string[] = [];
    for (const child of el.children) {
        if (!isElement(child) || skipped(child)) continue;
        if (child.tag === 'dt') {
            const term = tidyInline(renderInline(child, ctx));
            if (term) out.push(`**${term}**`);
        } else if (child.tag === 'dd') {
            const text = renderBlocks(child, ctx, true).trim();
            if (text) out.push(text);
        } else if (child.tag === 'div') {
            const nested = renderDefinitions(child, ctx);
            if (nested) out.push(nested);
        }
    }
    return out.join('\n');
}

function renderCallout(el: IElement, kind: TCallout, ctx: IRender): string {
    let title = '';
    const rest: TNode[] = [];
    for (const child of el.children) {
        if (!title && isElement(child) && (isCalloutTitle(child) || child.tag === 'summary')) {
            title = tidyInline(renderInline(child, ctx)).replace(/\n/g, ' ');
            continue;
        }
        rest.push(child);
    }
    const lines = [`[!${kind}]`];
    if (title && !PLAIN_CALLOUT_TITLES.has(title.toLowerCase().replace(/[\s:.!]+$/, '')))
        lines.push(`**${title}**`);
    const body = renderBlocks(el, ctx, false, rest).trim();
    if (body) lines.push(...body.split('\n'));
    return quoted(lines.join('\n'));
}

function renderDetails(el: IElement, ctx: IRender): string {
    const summary = el.children.find(
        (child): child is IElement => isElement(child) && child.tag === 'summary',
    );
    const title = summary ? tidyInline(renderInline(summary, ctx)).replace(/\n/g, ' ') : '';
    const body = renderBlocks(
        el,
        ctx,
        false,
        el.children.filter((child) => child !== summary),
    ).trim();
    return [title ? `**${title}**` : '', body].filter(Boolean).join('\n\n');
}

function renderBlock(el: IElement, ctx: IRender): string {
    switch (el.tag) {
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6': {
            const text = tidyInline(renderInline(el, ctx))
                .replace(/\n/g, ' ')
                .replace(/\s*[¶#]\s*$/, '');
            return text ? `${'#'.repeat(Number(el.tag[1]))} ${text}` : '';
        }
        case 'pre':
            return renderPre(el);
        case 'ul':
        case 'ol':
        case 'menu':
            return renderList(el, ctx);
        case 'blockquote': {
            const inner = renderBlocks(el, ctx).trim();
            return inner ? quoted(inner) : '';
        }
        case 'table':
            return renderTable(el, ctx);
        case 'hr':
            return '---';
        case 'dl':
            return renderDefinitions(el, ctx);
        default: {
            const callout = calloutOf(el);
            if (callout) return renderCallout(el, callout, ctx);
            if (el.tag === 'details') return renderDetails(el, ctx);
            return renderBlocks(el, ctx);
        }
    }
}

const ASSET =
    /\.(?:7z|apk|css|deb|dmg|eot|exe|gif|gz|ico|ipa|jpe?g|js|map|mjs|mp3|mp4|pdf|png|rar|rpm|svg|tar|tgz|ttf|webm|webp|woff2?|zip)$/i;

/** Ссылка в подвале сайта: «о нас», соцсети, политика — для чтения не нужны. */
function inFooter(el: IElement): boolean {
    for (let walk = el.parent; walk; walk = walk.parent)
        if (walk.tag === 'footer' || classesOf(walk).some((name) => /footer/i.test(name)))
            return true;
    return false;
}

/** Ссылки со всей страницы, которых нет в тексте: меню и оглавление сайта — свои первыми. */
function otherLinks(doc: IElement, ctx: IRender): IWebLink[] {
    const seen = new Map<string, string>();
    for (const el of findAll(doc, (node) => node.tag === 'a' && !!node.attrs.href)) {
        if (inFooter(el)) continue;
        const url = absoluteUrl(el.attrs.href, ctx);
        if (!url || url === ctx.page || ctx.inline.has(url) || ASSET.test(new URL(url).pathname))
            continue;
        const text = (
            textOf(el).replace(/\s+/g, ' ').trim() ||
            el.attrs.title ||
            el.attrs['aria-label'] ||
            ''
        )
            .replace(ZERO_WIDTH, '')
            .slice(0, 80);
        if (!seen.has(url) || (!seen.get(url) && text)) seen.set(url, text);
    }
    const host = ctx.base.hostname;
    const all = [...seen].map(([url, text]) => ({ url, text }));
    const own = (link: IWebLink) => new URL(link.url).hostname === host;
    return [...all.filter(own), ...all.filter((link) => !own(link))];
}

/** Страница → Markdown, заголовок, язык и ссылки. pageUrl — адрес, с которого её получили. */
export function parseHtmlPage(html: string, pageUrl: string): IWebParsed {
    const { root: doc, scripts } = parseDocument(html);
    const baseHref = findFirst(doc, (el) => el.tag === 'base' && !!el.attrs.href)?.attrs.href;
    let base: URL;
    try {
        base = new URL(baseHref ?? pageUrl, pageUrl);
    } catch {
        base = new URL(pageUrl);
    }
    const page = new URL(pageUrl);
    page.hash = '';
    const ctx: IRender = { base, page: page.href, inline: new Set() };
    const root = pickRoot(doc);
    const markdown = renderBlocks(root, ctx)
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    const titleEl = findFirst(doc, (el) => el.tag === 'title');
    const firstHeading = findFirst(root, (el) => el.tag === 'h1');
    const title =
        inlineText(String(titleEl?.children[0] ?? '')).trim() ||
        (firstHeading ? tidyInline(renderInline(firstHeading, ctx)) : '') ||
        null;
    const lang =
        findFirst(doc, (el) => el.tag === 'html')
            ?.attrs.lang?.split('-')[0]
            ?.toLowerCase() || null;
    return {
        title,
        lang,
        markdown,
        inline: [...ctx.inline],
        links: otherLinks(doc, ctx),
        scripted: markdown.length < 200 && scripts >= 3,
    };
}
