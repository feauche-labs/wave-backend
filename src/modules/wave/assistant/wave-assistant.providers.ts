/** Провайдеры ассистента: что это, как подключаются и куда слать запросы. */

export const ASSISTANT_PROVIDERS = [
    'openai',
    'anthropic',
    'openrouter',
    'zveno',
    'gptunnel',
] as const;
export type TAssistantProvider = (typeof ASSISTANT_PROVIDERS)[number];
export type TAssistantGateway = 'gptunnel' | 'openrouter' | 'zveno';
export type TAssistantMethod = 'key' | 'subscription';
/** Как говорить с моделью шлюза: формат Anthropic (для Claude) или Chat Completions. */
export type TGatewayProtocol = 'anthropic' | 'chat';

export const isAssistantProvider = (value: unknown): value is TAssistantProvider =>
    typeof value === 'string' && (ASSISTANT_PROVIDERS as readonly string[]).includes(value);

export const isGateway = (provider: TAssistantProvider): provider is TAssistantGateway =>
    provider === 'openrouter' || provider === 'zveno' || provider === 'gptunnel';

export interface IAssistantProviderInfo {
    key: TAssistantProvider;
    name: string;
    /** Модель вписывает владелец (шлюзы) или выбирает из списка провайдера. */
    typed: boolean;
    methods: TAssistantMethod[];
    /** Где взять ключ. */
    keysUrl: string;
    /** Список моделей на сайте провайдера (для шлюзов). */
    modelsUrl: null | string;
    /** Пример названия модели. */
    example: null | string;
}

export const PROVIDER_INFO: Record<TAssistantProvider, IAssistantProviderInfo> = {
    openai: {
        key: 'openai',
        name: 'OpenAI',
        typed: false,
        methods: ['subscription', 'key'],
        keysUrl: 'https://platform.openai.com/settings/organization/api-keys',
        modelsUrl: null,
        example: null,
    },
    anthropic: {
        key: 'anthropic',
        name: 'Anthropic',
        typed: false,
        methods: ['key'],
        keysUrl: 'https://platform.claude.com/settings/keys',
        modelsUrl: null,
        example: null,
    },
    openrouter: {
        key: 'openrouter',
        name: 'OpenRouter',
        typed: true,
        methods: ['key'],
        keysUrl: 'https://openrouter.ai/settings/keys',
        modelsUrl: 'https://openrouter.ai/models',
        example: 'anthropic/claude-sonnet-4.5',
    },
    zveno: {
        key: 'zveno',
        name: 'zveno.ai',
        typed: true,
        methods: ['key'],
        keysUrl: 'https://zveno.ai/api-keys',
        modelsUrl: 'https://zveno.ai/models',
        example: 'anthropic/claude-sonnet-5.5',
    },
    gptunnel: {
        key: 'gptunnel',
        name: 'GPTunnel',
        typed: true,
        methods: ['key'],
        keysUrl: 'https://gptunnel.ru/profile',
        modelsUrl: 'https://www.gptunnel.ru/ru/prices',
        example: 'claude-sonnet-4-5',
    },
};

/** Адреса шлюзов: Chat Completions и вход в формате Anthropic. */
export const GATEWAY_URLS: Record<
    TAssistantGateway,
    { chat: string; messages: string; models: string }
> = {
    openrouter: {
        chat: 'https://openrouter.ai/api/v1/chat/completions',
        messages: 'https://openrouter.ai/api/v1/messages',
        models: 'https://openrouter.ai/api/v1/models',
    },
    zveno: {
        chat: 'https://api.zveno.ai/v1/chat/completions',
        messages: 'https://api.zveno.ai/v1/messages',
        models: 'https://api.zveno.ai/v1/models',
    },
    gptunnel: {
        chat: 'https://gptunnel.ru/v1/chat/completions',
        messages: 'https://gptunnel.ru/v1/messages',
        models: 'https://gptunnel.ru/v1/models',
    },
};

export const ANTHROPIC_URL = 'https://api.anthropic.com/v1';
export const OPENAI_URL = 'https://api.openai.com/v1';

/** Заголовки входа у шлюза: у GPTunnel в Chat Completions ключ идёт без «Bearer». */
export function gatewayHeaders(
    gateway: TAssistantGateway,
    key: string,
    protocol: TGatewayProtocol,
): Record<string, string> {
    if (protocol === 'anthropic')
        return gateway === 'gptunnel' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` };
    if (gateway === 'gptunnel') return { authorization: key };
    if (gateway === 'openrouter') return { authorization: `Bearer ${key}`, 'X-Title': 'Wave' };
    return { authorization: `Bearer ${key}` };
}

/** Модель Claude у шлюза — сначала пробуем вход в формате Anthropic: размышления модели и кэш работают как у самого Anthropic. */
/**
 * Как говорить с моделью шлюза: Claude — в формате Anthropic (размышления и кэш как у Anthropic); у GPTunnel —
 * всегда обычным путём: там стоимость в рублях приходит прямо в ответе, а в формате Anthropic её нет.
 */
export const preferredProtocol = (model: string, provider?: TAssistantGateway): TGatewayProtocol =>
    provider !== 'gptunnel' && /claude/i.test(model) ? 'anthropic' : 'chat';

/** Ссылка на модель: провайдер + название модели у провайдера. */
export interface IAssistantModelRef {
    provider: TAssistantProvider;
    model: string;
}

export const sameModel = (a: IAssistantModelRef | null, b: IAssistantModelRef | null) =>
    !!a && !!b && a.provider === b.provider && a.model === b.model;
