import { Injectable, Logger } from '@nestjs/common';

import { ILlmTool, TRUNCATED_INPUT } from './llm/llm.types';
import { WaveAssistantMemoryService } from './wave-assistant-memory.service';
import { WaveAssistantFleetReader } from './wave-assistant-read-fleet.service';
import { WaveAssistantPanelReader } from './wave-assistant-read-panel.service';
import { toolJson } from './wave-assistant.sanitize';
import { IAssistantAdvice, IAssistantRemembered, TAssistantCheck } from './wave-assistant.types';

/**
 * Инструменты ассистента. Сейчас все — чтение (kind: read); единственная запись — своя память. На будущее
 * (действия вроде «установить ноду на сервер») у инструмента будет kind: action и своё право в настройках.
 */
export type TToolKind = 'action' | 'memory' | 'read';

interface IToolDefinition extends ILlmTool {
    kind: TToolKind;
}

export interface IToolContext {
    conversationUuid: string;
    conversationTitle: string;
    /** Вопрос владельца в этом ходе. */
    ownerText: string;
}

export interface IToolOutcome {
    content: string;
    /** Что посмотрел — для строки «Посмотрел: …». */
    label: string;
    advice?: IAssistantAdvice;
    remembered?: IAssistantRemembered;
    error?: boolean;
}

const PERIODS = ['1h', '24h', '7d', '30d'] as const;
type TPeriod = (typeof PERIODS)[number];
const PERIOD_TEXT: Record<TPeriod, string> = {
    '1h': 'за час',
    '24h': 'за сутки',
    '7d': 'за неделю',
    '30d': 'за 30 дней',
};

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
});

const TOOLS: IToolDefinition[] = [
    {
        name: 'get_overview',
        kind: 'read',
        description:
            'Сводка панели «что требует внимания»: ноды не на связи, активные события, что скоро оплачивать, домены и сертификаты на исходе, последняя резервная копия, интеграции и их балансы. Начинай с неё общие вопросы.',
        parameters: object({}),
    },
    {
        name: 'get_nodes',
        kind: 'read',
        description:
            'Список нод: состояние, онлайн, нагрузка на ядро, память, сеть, версия Xray, провайдер, папка, метка БС, активные события, резервные IP, трафик. query — фильтр по имени, адресу, тегу или провайдеру.',
        parameters: object({
            query: { type: 'string', description: 'Часть имени, адреса, тега или провайдера' },
        }),
    },
    {
        name: 'get_node',
        kind: 'read',
        description:
            'Одна нода целиком: состояние и ошибка связи, система, профиль и входы (протокол, порт, SNI), хосты подписки, последние проверки (Check-Host, DPI Checker, BS Checker), события, свои правила сценариев и срабатывания, резервные IP, обслуживание, пороги, обычный онлайн, сутки.',
        parameters: object(
            { node: { type: 'string', description: 'Имя ноды, её адрес или UUID' } },
            ['node'],
        ),
    },
    {
        name: 'get_metrics',
        kind: 'read',
        description:
            'История метрик: по ноде (онлайн, нагрузка на ядро, память, сеть, доля времени на связи) или по всему парку (онлайн, трафик, события, ноды за период). Без node — весь парк.',
        parameters: object(
            {
                node: { type: 'string', description: 'Имя ноды; пусто — весь парк' },
                period: { type: 'string', enum: [...PERIODS], description: '1h, 24h, 7d или 30d' },
            },
            ['period'],
        ),
    },
    {
        name: 'get_capacity',
        kind: 'read',
        description:
            'Ёмкость нод за 14 дней: процессор, память и канал в пиковый онлайн и сколько ещё пользователей выдержит каждая нода.',
        parameters: object({}),
    },
    {
        name: 'get_events',
        kind: 'read',
        description:
            'События по нодам (сбои и предупреждения, которые панель заметила сама): список и сводка. status: active (по умолчанию), all или resolved; node — только эта нода.',
        parameters: object({
            status: { type: 'string', enum: ['active', 'all', 'resolved'] },
            node: { type: 'string', description: 'Имя ноды' },
            limit: { type: 'number', description: 'Сколько событий, до 50' },
        }),
    },
    {
        name: 'get_event',
        kind: 'read',
        description:
            'Одно событие целиком: подробности, хронология, нода сейчас, последние проверки, что сделал сценарий, похожие события за неделю. id — UUID из ссылки события.',
        parameters: object({ id: { type: 'string', description: 'UUID события' } }, ['id']),
    },
    {
        name: 'get_scenarios',
        kind: 'read',
        description:
            'Сценарии: таблица «событие → что делает панель» (проверка, резервный IP, отключение и переименование хостов), свои правила нод, последние срабатывания, хосты, которые сценарий держит отключёнными или переименованными.',
        parameters: object({ node: { type: 'string', description: 'Только эта нода' } }),
    },
    {
        name: 'get_integrations',
        kind: 'read',
        description:
            'Интеграции. section: status — что подключено и балансы; dns — DNS-записи (Cloudflare, REG.RU), на какие ноды ведут, автозамена, последние изменения; domains — сроки сертификатов и доменов; dpi — проверки DPI Checker, расписание, баланс; bs — проверки BS Checker, арендованные точки входа и мосты.',
        parameters: object(
            { section: { type: 'string', enum: ['status', 'dns', 'domains', 'dpi', 'bs'] } },
            ['section'],
        ),
    },
    {
        name: 'get_billing',
        kind: 'read',
        description:
            'Оплаты: серверы, аренда входов, домены, сертификаты — суммы, период, оплачено до, что скоро платить и что просрочено; прогноз расходов; провайдеры.',
        parameters: object({}),
    },
    {
        name: 'get_users',
        kind: 'read',
        description:
            'Пользователи Remnawave. mode: summary — сколько всего, по статусам, онлайн, у кого скоро кончится срок, кто больше всех потратил трафика; search — поиск по части имени, тегу или Telegram ID; user — один пользователь по имени или Telegram ID (срок, трафик, устройства, сквады, когда открывал подписку). Ключей и ссылок подписок здесь нет.',
        parameters: object(
            {
                mode: { type: 'string', enum: ['summary', 'search', 'user'] },
                query: { type: 'string', description: 'Имя, часть имени, тег или Telegram ID' },
            },
            ['mode'],
        ),
    },
    {
        name: 'get_config',
        kind: 'read',
        description:
            'Конфигурация Remnawave (без секретов). section: profiles — профили Xray и их входы; profile — один профиль целиком (name); snippets — сниппеты (name — содержимое одного); hosts — хосты подписки (name — фильтр); squads — внутренние и внешние сквады; subscription — настройки подписки, шаблоны, страницы подписки; plugins — плагины нод.',
        parameters: object(
            {
                section: {
                    type: 'string',
                    enum: [
                        'profiles',
                        'profile',
                        'snippets',
                        'hosts',
                        'squads',
                        'subscription',
                        'plugins',
                    ],
                },
                name: { type: 'string', description: 'Имя профиля, сниппета или фильтр хостов' },
            },
            ['section'],
        ),
    },
    {
        name: 'get_panel',
        kind: 'read',
        description:
            'Настройки и служебное. section: settings — мониторинг (пороги), Telegram (включён ли, какие события выключены), вебхук, вход, свои сайты; backups — резервные копии и расписание; audit — журнал действий (кто, что и когда менял; query — поиск, period — today, 7d, 30d, 90d); sites — свои сайты в шапке.',
        parameters: object(
            {
                section: { type: 'string', enum: ['settings', 'backups', 'audit', 'sites'] },
                query: { type: 'string' },
                period: { type: 'string', enum: ['today', '7d', '30d', '90d'] },
            },
            ['section'],
        ),
    },
    {
        name: 'recommend_check',
        kind: 'read',
        description:
            'Посоветовать владельцу проверку ноды снаружи — под ответом появится карточка «Рекомендую проверить» с кнопкой «Открыть проверку». Сам ничего не запускает. check: tcp — порт через Check-Host (бесплатно); dpi — DPI Checker (платно); bs — BS Checker для ноды белого списка (платно). Не больше двух за ответ.',
        parameters: object(
            {
                check: { type: 'string', enum: ['tcp', 'dpi', 'bs'] },
                node: { type: 'string', description: 'Имя ноды' },
                reason: { type: 'string', description: 'Зачем — одной фразой для владельца' },
            },
            ['check', 'node', 'reason'],
        ),
    },
    {
        name: 'remember',
        kind: 'memory',
        description:
            'Записать в свою память то, что владелец сам объяснил: значение его слова или сокращения, факт о его панели (аренда, как называет ноды, договорённость). Только со слов владельца. id — поправить уже записанное (номер из списка памяти) вместо новой записи.',
        parameters: object(
            {
                text: { type: 'string', description: 'Одна короткая законченная мысль' },
                id: { type: 'string', description: 'Номер записи, если правим её' },
            },
            ['text'],
        ),
    },
];

const SECTION_LABELS: Record<string, string> = {
    status: 'Интеграции',
    dns: 'DNS-записи',
    domains: 'Домены',
    dpi: 'DPI Checker',
    bs: 'BS Checker',
    profiles: 'Профили',
    profile: 'Профиль',
    snippets: 'Сниппеты',
    hosts: 'Хосты',
    squads: 'Сквады',
    subscription: 'Настройки подписки',
    plugins: 'Плагины',
    settings: 'Настройки панели',
    backups: 'Резервные копии',
    audit: 'Журнал действий',
    sites: 'Свои сайты',
};

const str = (value: unknown): null | string =>
    typeof value === 'string' && value.trim() ? value.trim() : null;

@Injectable()
export class WaveAssistantToolsService {
    private readonly logger = new Logger(WaveAssistantToolsService.name);

    constructor(
        private readonly fleet: WaveAssistantFleetReader,
        private readonly panel: WaveAssistantPanelReader,
        private readonly memory: WaveAssistantMemoryService,
    ) {}

    /** Инструменты для модели; действий пока нет — только чтение и своя память. */
    public definitions(): ILlmTool[] {
        return TOOLS.filter((tool) => tool.kind !== 'action').map(
            ({ kind: _kind, ...tool }) => tool,
        );
    }

    /** Что показать, пока инструмент работает: «Смотрю: Нода «Германия-1»». */
    public label(name: string, raw: unknown): string {
        const input = (raw ?? {}) as Record<string, unknown>;
        switch (name) {
            case 'get_overview':
                return 'Сводка панели';
            case 'get_nodes':
                return str(input.query) ? `Ноды: «${str(input.query)}»` : 'Ноды';
            case 'get_node':
                return `Нода «${str(input.node) ?? '?'}»`;
            case 'get_metrics': {
                const period = PERIODS.includes(input.period as TPeriod)
                    ? PERIOD_TEXT[input.period as TPeriod]
                    : '';
                return str(input.node)
                    ? `Метрики «${str(input.node)}» ${period}`
                    : `Метрики парка ${period}`;
            }
            case 'get_capacity':
                return 'Ёмкость нод';
            case 'get_events':
                return str(input.node) ? `События «${str(input.node)}»` : 'События';
            case 'get_event':
                return 'Событие';
            case 'get_scenarios':
                return 'Сценарии';
            case 'get_integrations':
            case 'get_config':
            case 'get_panel':
                return SECTION_LABELS[String(input.section)] ?? 'Панель';
            case 'get_billing':
                return 'Оплаты';
            case 'get_users':
                return 'Пользователи';
            case 'recommend_check':
                return 'Совет проверки';
            case 'remember':
                return 'Память';
            default:
                return name;
        }
    }

    public async run(name: string, raw: unknown, context: IToolContext): Promise<IToolOutcome> {
        const label = this.label(name, raw);
        if (raw === TRUNCATED_INPUT || (raw as { __truncated?: boolean } | null)?.__truncated)
            return {
                label,
                error: true,
                content:
                    'Вызов оборвался на пределе длины ответа — аргументы неполные. Повторите вызов короче.',
            };
        const input = (raw ?? {}) as Record<string, unknown>;
        try {
            switch (name) {
                case 'get_overview':
                    return { label, content: toolJson(await this.overview()) };
                case 'get_nodes':
                    return {
                        label,
                        content: toolJson(await this.fleet.nodes(str(input.query) ?? undefined)),
                    };
                case 'get_node':
                    return {
                        label,
                        content: toolJson(await this.fleet.node(str(input.node) ?? '')),
                    };
                case 'get_metrics': {
                    const period = PERIODS.includes(input.period as TPeriod)
                        ? (input.period as TPeriod)
                        : '24h';
                    return {
                        label,
                        content: toolJson(await this.fleet.metricsOf(str(input.node), period)),
                    };
                }
                case 'get_capacity':
                    return { label, content: toolJson(await this.fleet.capacity()) };
                case 'get_events': {
                    const status = ['active', 'all', 'resolved'].includes(String(input.status))
                        ? (input.status as 'active' | 'all' | 'resolved')
                        : 'active';
                    const limit = typeof input.limit === 'number' ? input.limit : 20;
                    return {
                        label,
                        content: toolJson(await this.fleet.events(status, str(input.node), limit)),
                    };
                }
                case 'get_event': {
                    const data = await this.fleet.event(str(input.id) ?? '');
                    const title = (data as { title?: string; node?: null | string }).title;
                    const node = (data as { node?: null | string }).node;
                    return {
                        label: title ? `Событие «${title}${node ? ` · ${node}` : ''}»` : label,
                        content: toolJson(data),
                    };
                }
                case 'get_scenarios':
                    return {
                        label,
                        content: toolJson(await this.fleet.scenarios(str(input.node))),
                    };
                case 'get_integrations': {
                    const section = ['status', 'dns', 'domains', 'dpi', 'bs'].includes(
                        String(input.section),
                    )
                        ? (input.section as 'bs' | 'dns' | 'domains' | 'dpi' | 'status')
                        : 'status';
                    return { label, content: toolJson(await this.panel.integrationsOf(section)) };
                }
                case 'get_billing':
                    return { label, content: toolJson(await this.panel.billingOf()) };
                case 'get_users': {
                    const mode = ['summary', 'search', 'user'].includes(String(input.mode))
                        ? (input.mode as 'search' | 'summary' | 'user')
                        : 'summary';
                    return {
                        label,
                        content: toolJson(await this.panel.users(mode, str(input.query))),
                    };
                }
                case 'get_config': {
                    const sections = [
                        'profiles',
                        'profile',
                        'snippets',
                        'hosts',
                        'squads',
                        'subscription',
                        'plugins',
                    ];
                    const section = sections.includes(String(input.section))
                        ? String(input.section)
                        : 'profiles';
                    return {
                        label,
                        content: toolJson(
                            await this.panel.config(
                                section as Parameters<WaveAssistantPanelReader['config']>[0],
                                str(input.name),
                            ),
                        ),
                    };
                }
                case 'get_panel': {
                    const section = ['settings', 'backups', 'audit', 'sites'].includes(
                        String(input.section),
                    )
                        ? (input.section as 'audit' | 'backups' | 'settings' | 'sites')
                        : 'settings';
                    return {
                        label,
                        content: toolJson(
                            await this.panel.panel(
                                section,
                                str(input.query),
                                String(input.period ?? 'today'),
                            ),
                        ),
                    };
                }
                case 'recommend_check':
                    return this.recommend(input, label);
                case 'remember':
                    return this.remember(input, context, label);
                default:
                    return {
                        label,
                        error: true,
                        content: `Инструмента «${name}» нет. Используйте только перечисленные.`,
                    };
            }
        } catch (error) {
            this.logger.warn(
                `tool ${name}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return {
                label,
                error: true,
                content:
                    'Не удалось прочитать эти данные сейчас. Ответьте по тому, что уже есть, и скажите владельцу, чего не хватило.',
            };
        }
    }

    private async overview() {
        const [fleet, payments, domains, backups, integrations, scenarios] = await Promise.all([
            this.fleet.fleetSummary(),
            this.panel.paymentsSoon().catch(() => null),
            this.panel.domainsAttention().catch(() => null),
            this.panel.backupsBrief().catch(() => null),
            this.panel.integrationsBrief().catch(() => null),
            this.fleet.scenarios(null).catch(() => null),
        ]);
        return {
            ...fleet,
            payments,
            domains,
            backups,
            integrations,
            hostsHeldByScenarios: scenarios?.hostsHeldNow?.length
                ? scenarios.hostsHeldNow
                : undefined,
        };
    }

    private async recommend(input: Record<string, unknown>, label: string): Promise<IToolOutcome> {
        const check = ['tcp', 'dpi', 'bs'].includes(String(input.check))
            ? (input.check as TAssistantCheck)
            : null;
        const node = str(input.node) ? await this.fleet.findNode(str(input.node)!) : null;
        if (!check || !node)
            return {
                label,
                error: true,
                content: node
                    ? 'Неизвестная проверка: tcp, dpi или bs.'
                    : `Нода «${str(input.node) ?? ''}» не найдена.`,
            };
        const reason = (str(input.reason) ?? '').slice(0, 300);
        return {
            label,
            advice: {
                check,
                nodeUuid: node.uuid,
                nodeName: node.name,
                address: node.address,
                reason,
            },
            content:
                'Карточка совета показана владельцу под ответом. В тексте ответа её не пересказывайте.',
        };
    }

    private async remember(
        input: Record<string, unknown>,
        context: IToolContext,
        label: string,
    ): Promise<IToolOutcome> {
        const text = str(input.text);
        if (!text) return { label, error: true, content: 'Пустая запись — нечего запоминать.' };
        const id = str(input.id);
        const saved = id
            ? await this.memory.update(id, text, 'assistant')
            : await this.memory.add({
                  text,
                  author: 'assistant',
                  conversationUuid: context.conversationUuid,
                  conversationTitle: context.conversationTitle,
              });
        return {
            label,
            remembered: { uuid: saved.uuid, text: saved.text },
            content: `Записано в память (${saved.uuid.slice(0, 8)}). Владелец увидит «Запомнил: …» под ответом.`,
        };
    }

    /** Данные для вопроса из окна ноды или со страницы события. */
    public context(kind: 'event' | 'node', id: string) {
        return this.fleet.context(kind, id);
    }
}
