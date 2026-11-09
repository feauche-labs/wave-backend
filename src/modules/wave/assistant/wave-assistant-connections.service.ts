import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { decryptWaveSecret, encryptWaveSecret } from '../wave-env';
import { tl } from '../wave-language';
import { AnthropicClient, ANTHROPIC_VERSION } from './llm/anthropic.client';
import { ChatCompletionsClient } from './llm/chat-completions.client';
import { ILlmClient, ILlmCost, ILlmTool, LlmError } from './llm/llm.types';
import { ResponsesClient } from './llm/responses.client';
import {
    costFromPrice,
    ICatalogModel,
    IModelPrice,
    WaveAssistantCatalogService,
} from './wave-assistant-catalog.service';
import {
    IChatgptAccount,
    IChatgptTokens,
    WaveAssistantChatgptService,
} from './wave-assistant-chatgpt.service';
import { llmErrorText } from './wave-assistant.errors';
import {
    ANTHROPIC_URL,
    ASSISTANT_PROVIDERS,
    GATEWAY_URLS,
    gatewayHeaders,
    IAssistantModelRef,
    IAssistantProviderInfo,
    isGateway,
    OPENAI_URL,
    preferredProtocol,
    PROVIDER_INFO,
    TAssistantGateway,
    TAssistantMethod,
    TAssistantProvider,
    TGatewayProtocol,
} from './wave-assistant.providers';

const SETTINGS_KEY = 'assistant:providers';
const MODELS_TTL_MS = 60 * 60 * 1000;
/** Сколько моделей можно вписать у одного шлюза. */
export const TYPED_MODELS_MAX = 10;

interface IStoredProvider {
    method: TAssistantMethod;
    /** Ключ или токены подписки (JSON) — зашифровано ключом панели. */
    secret: { enc: string };
    /** Вписанные модели шлюза. */
    models: string[];
    /** Как говорить с моделью шлюза — определено проверкой. */
    protocols: Record<string, TGatewayProtocol>;
    /** GPTunnel: тратить личный счёт, а не счёт организации. */
    wallet: boolean;
    account: IChatgptAccount | null;
    connectedAt: string;
}

interface IStored {
    providers: Partial<Record<TAssistantProvider, IStoredProvider>>;
    defaultModel: IAssistantModelRef | null;
}

export interface IAssistantProviderView extends IAssistantProviderInfo {
    connected: boolean;
    method: null | TAssistantMethod;
    account: IChatgptAccount | null;
    models: string[];
    connectedAt: null | string;
}

export interface IAssistantModelOption extends IAssistantModelRef {
    label: string;
    /** Через что: «подписка ChatGPT», «OpenRouter»… */
    via: string;
    /** Цена за миллион токенов, если известна: «2 $ / 10 $». */
    price: null | string;
}

export interface IAssistantStatusView {
    connected: boolean;
    defaultModel: IAssistantModelRef | null;
    providers: IAssistantProviderView[];
}

export interface IAssistantBalanceView {
    /** balance — остаток на счёте, remaining — остаток лимита ключа, spent — потрачено (лимит не задан). */
    kind: 'balance' | 'remaining' | 'spent';
    amount: number;
    currency: 'RUB' | 'USD';
}

export interface IAssistantTestResult {
    /** Модель ответила. */
    ok: boolean;
    /** Модель вызвала инструмент — значит, сможет смотреть панель. */
    tools: boolean;
    message: string;
    balance: IAssistantBalanceView | null;
}

/** Готовая к разговору модель: клиент, подписи и как считать стоимость. */
export interface IResolvedModel extends IAssistantModelRef {
    client: ILlmClient;
    label: string;
    via: string;
    /** Цена из каталога — если провайдер не сообщает стоимость сам. */
    estimate: ((usage: Parameters<typeof costFromPrice>[0]) => ILlmCost | null) | null;
    /** Точная стоимость по номерам запросов (zveno считает её после ответа); null — ещё не готова. */
    exactCost: ((requestIds: string[]) => Promise<ILlmCost | null>) | null;
}

const PING_TOOL: ILlmTool = {
    name: 'ping',
    description: 'Connection check. Call it once.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
};

const emptyStored = (): IStored => ({ providers: {}, defaultModel: null });

const appSecret = (): string => {
    const value = process.env.APP_SECRET;
    if (!value) throw new BadRequestException('APP_SECRET is not set');
    return value;
};

/** Ключ годится для заголовка: латиница, цифры, знаки, без пробелов. */
function checkKeyShape(key: string) {
    if (!/^[\x21-\x7E]{8,512}$/.test(key))
        throw new BadRequestException(
            tl(
                'This does not look like a key: a key has only Latin letters, digits and signs, without spaces. Copy it again in full.',
                'Это не похоже на ключ: в ключе только латинские буквы, цифры и знаки, без пробелов и русских букв. Скопируйте его заново целиком.',
            ),
        );
}

/** Название модели шлюза: как на сайте провайдера, без пробелов. */
export function cleanModelName(model: string): string {
    const value = model.trim();
    if (!/^[\w.:/@+-]{1,120}$/.test(value))
        throw new BadRequestException(
            tl(
                `«${model}» does not look like a model name. Copy it from the provider website.`,
                `«${model}» не похоже на название модели. Скопируйте его с сайта провайдера.`,
            ),
        );
    return value;
}

const priceText = (price: IModelPrice | null): null | string => {
    if (!price) return null;
    const unit = price.currency === 'USD' ? '$' : '₽';
    const round = (value: number) => Math.round(value * 1e6 * 100) / 100;
    return `${round(price.input)} ${unit} / ${round(price.output)} ${unit}`;
};

/**
 * Подключения ассистента: ключи и подписка, модели, проверка, баланс. Хранится одной строкой wave_settings,
 * секреты зашифрованы ключом панели и в браузер не уходят.
 */
@Injectable()
export class WaveAssistantConnectionsService {
    private readonly logger = new Logger(WaveAssistantConnectionsService.name);
    private modelLists = new Map<string, { at: number; value: IAssistantModelOption[] }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly catalog: WaveAssistantCatalogService,
        private readonly chatgpt: WaveAssistantChatgptService,
    ) {}

    // ── Хранение ──

    private async load(): Promise<IStored> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: SETTINGS_KEY } });
        const value = (row?.value ?? null) as null | Partial<IStored>;
        if (!value || typeof value !== 'object') return emptyStored();
        return { providers: value.providers ?? {}, defaultModel: value.defaultModel ?? null };
    }

    private async save(value: IStored): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key: SETTINGS_KEY },
            create: { key: SETTINGS_KEY, value: value as object },
            update: { value: value as object },
        });
        this.modelLists.clear();
    }

    private secretOf(stored: IStoredProvider): string {
        return decryptWaveSecret(stored.secret.enc, appSecret());
    }

    // ── Что показать ──

    public async status(): Promise<IAssistantStatusView> {
        const stored = await this.load();
        const providers = ASSISTANT_PROVIDERS.map((key): IAssistantProviderView => {
            const saved = stored.providers[key];
            return {
                ...PROVIDER_INFO[key],
                connected: !!saved,
                method: saved?.method ?? null,
                account: saved?.account ?? null,
                models: saved?.models ?? [],
                connectedAt: saved?.connectedAt ?? null,
            };
        });
        return {
            connected: providers.some((provider) => provider.connected),
            defaultModel: await this.defaultModel(stored),
            providers,
        };
    }

    /** Модель по умолчанию; если её провайдера отключили — первая из доступных. */
    public async defaultModel(stored?: IStored): Promise<IAssistantModelRef | null> {
        const value = stored ?? (await this.load());
        const current = value.defaultModel;
        if (current && value.providers[current.provider]) {
            const saved = value.providers[current.provider];
            if (!isGateway(current.provider) || saved?.models.includes(current.model))
                return current;
        }
        for (const key of ASSISTANT_PROVIDERS) {
            const saved = value.providers[key];
            if (!saved) continue;
            if (isGateway(key) && saved.models[0]) return { provider: key, model: saved.models[0] };
            if (!isGateway(key)) {
                const first = (await this.providerModels(key).catch(() => []))[0];
                if (first) return { provider: key, model: first.model };
            }
        }
        return null;
    }

    public async setDefault(ref: IAssistantModelRef): Promise<void> {
        const stored = await this.load();
        if (!stored.providers[ref.provider])
            throw new BadRequestException(
                tl('Connect this provider first.', 'Сначала подключите этого провайдера.'),
            );
        stored.defaultModel = { provider: ref.provider, model: ref.model };
        await this.save(stored);
    }

    /** Все модели подключённых провайдеров — для выбора в чате и модели по умолчанию. */
    public async modelOptions(): Promise<IAssistantModelOption[]> {
        const stored = await this.load();
        const lists = await Promise.all(
            ASSISTANT_PROVIDERS.filter((key) => stored.providers[key]).map((key) =>
                this.providerModels(key, stored).catch((error: unknown) => {
                    this.logger.warn(`models ${key}: ${String(error)}`);
                    return [] as IAssistantModelOption[];
                }),
            ),
        );
        return lists.flat();
    }

    /** Модели одного подключённого провайдера (список у провайдера кэшируется на час). */
    public async providerModels(
        provider: TAssistantProvider,
        given?: IStored,
    ): Promise<IAssistantModelOption[]> {
        const stored = given ?? (await this.load());
        const saved = stored.providers[provider];
        if (!saved) return [];
        const via = this.viaOf(provider, saved.method);
        if (isGateway(provider)) {
            return Promise.all(
                saved.models.map(async (model) => ({
                    provider,
                    model,
                    label: model,
                    via,
                    price: priceText(
                        await this.catalog.price(provider, model, this.secretOf(saved)),
                    ),
                })),
            );
        }
        const cacheKey = `${provider}:${saved.method}:${saved.connectedAt}`;
        const cached = this.modelLists.get(cacheKey);
        if (cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.value;
        const list =
            provider === 'openai' && saved.method === 'subscription'
                ? this.chatgpt.models().map((model) => ({
                      id: model.id,
                      name: model.name,
                      price: null,
                      tools: true,
                      released: null,
                  }))
                : await this.listedModels(provider, this.secretOf(saved));
        const value = list.map((model) => ({
            provider,
            model: model.id,
            label: model.name,
            via,
            price: priceText(model.price),
        }));
        this.modelLists.set(cacheKey, { at: Date.now(), value });
        return value;
    }

    /** Список моделей OpenAI или Anthropic по ключу: у провайдера + каталог (цена, умеет ли инструменты). */
    public async listedModels(provider: TAssistantProvider, key: string): Promise<ICatalogModel[]> {
        if (provider !== 'openai' && provider !== 'anthropic') return [];
        const known = await this.catalog.known(provider);
        const byId = new Map(known.map((model) => [model.id, model]));
        const ids =
            provider === 'openai' ? await this.openaiIds(key) : await this.anthropicIds(key);
        return ids
            .map((item): ICatalogModel => {
                const info = byId.get(item.id);
                return {
                    id: item.id,
                    name: info?.name ?? item.name ?? item.id,
                    price: info?.price ?? null,
                    tools: info?.tools ?? null,
                    released: info?.released ?? item.created ?? null,
                };
            })
            .filter((model) => model.tools !== false)
            .sort(
                (a, b) =>
                    (b.released ?? '').localeCompare(a.released ?? '') || a.id.localeCompare(b.id),
            );
    }

    private async openaiIds(
        key: string,
    ): Promise<{ created: null | string; id: string; name: null | string }[]> {
        const data = await this.getJson(`${OPENAI_URL}/models`, { authorization: `Bearer ${key}` });
        const list = Array.isArray((data as { data?: unknown }).data)
            ? (data as { data: unknown[] }).data
            : [];
        return (
            list
                .map((item) => item as Record<string, unknown>)
                .filter((item) => typeof item.id === 'string')
                .map((item) => ({
                    id: item.id as string,
                    name: null,
                    created:
                        typeof item.created === 'number'
                            ? new Date(item.created * 1000).toISOString().slice(0, 10)
                            : null,
                }))
                // Только модели для разговора: без картинок, голоса, поиска, встраиваний и старых completion.
                .filter(
                    (item) =>
                        /^(gpt-|o\d|chatgpt-)/.test(item.id) &&
                        !/(audio|realtime|tts|transcribe|image|embedding|moderation|instruct|search|dall-e|whisper|babbage|davinci)/.test(
                            item.id,
                        ),
                )
        );
    }

    private async anthropicIds(
        key: string,
    ): Promise<{ created: null | string; id: string; name: null | string }[]> {
        const data = await this.getJson(`${ANTHROPIC_URL}/models?limit=100`, {
            'x-api-key': key,
            'anthropic-version': ANTHROPIC_VERSION,
        });
        const list = Array.isArray((data as { data?: unknown }).data)
            ? (data as { data: unknown[] }).data
            : [];
        return list
            .map((item) => item as Record<string, unknown>)
            .filter((item) => typeof item.id === 'string')
            .map((item) => ({
                id: item.id as string,
                name: typeof item.display_name === 'string' ? item.display_name : null,
                created: typeof item.created_at === 'string' ? item.created_at.slice(0, 10) : null,
            }));
    }

    private async getJson(url: string, headers: Record<string, string>): Promise<unknown> {
        let response: Response;
        try {
            response = await fetch(url, {
                headers: { accept: 'application/json', ...headers },
                signal: AbortSignal.timeout(30_000),
            });
        } catch (error) {
            throw new LlmError('network', null, String(error));
        }
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            const { errorFromStatus } = await import('./llm/llm.types');
            throw errorFromStatus(
                response.status,
                body.slice(0, 1000),
                response.headers.get('retry-after'),
            );
        }
        return response.json();
    }

    private viaOf(provider: TAssistantProvider, method: TAssistantMethod): string {
        if (provider === 'openai')
            return method === 'subscription'
                ? tl('ChatGPT subscription', 'подписка ChatGPT')
                : 'OpenAI';
        return PROVIDER_INFO[provider].name;
    }

    // ── Подключение ──

    /**
     * Подключить по ключу или сохранить правку (модели, ключ). У OpenAI и Anthropic ключ проверяется списком
     * моделей; у шлюзов каждая новая модель — пробным вопросом (так же узнаём, как с ней говорить).
     */
    public async connectKey(
        provider: TAssistantProvider,
        input: { key?: string; models?: string[] },
    ): Promise<IAssistantStatusView> {
        const stored = await this.load();
        const previous = stored.providers[provider];
        const key =
            input.key?.trim() || (previous?.method === 'key' ? this.secretOf(previous) : '');
        if (!key) throw new BadRequestException(tl('Enter the key.', 'Введите ключ.'));
        checkKeyShape(key);

        const next: IStoredProvider = {
            method: 'key',
            secret: { enc: encryptWaveSecret(key, appSecret()) },
            models: [],
            protocols: {},
            wallet: false,
            account: null,
            connectedAt:
                previous?.method === 'key' && previous.connectedAt
                    ? previous.connectedAt
                    : new Date().toISOString(),
        };

        if (isGateway(provider)) {
            const models = [
                ...new Set((input.models ?? previous?.models ?? []).map(cleanModelName)),
            ];
            if (!models.length)
                throw new BadRequestException(
                    tl('Enter at least one model.', 'Впишите хотя бы одну модель.'),
                );
            if (models.length > TYPED_MODELS_MAX)
                throw new BadRequestException(
                    tl(
                        `No more than ${TYPED_MODELS_MAX} models.`,
                        `Не больше ${TYPED_MODELS_MAX} моделей.`,
                    ),
                );
            next.wallet = provider === 'gptunnel' ? await this.gptunnelWallet(key) : false;
            const sameKey = previous?.method === 'key' && this.secretOf(previous) === key;
            for (const model of models) {
                const known = sameKey ? previous?.protocols[model] : undefined;
                if (known) {
                    next.protocols[model] = known;
                    continue;
                }
                try {
                    next.protocols[model] = (
                        await this.probe(provider, key, model, next.wallet)
                    ).protocol;
                } catch (error) {
                    // Неверный ключ или неизвестная модель — не сохраняем. Нет денег, перегрузка, сбой — модель
                    // сохраняем как есть: проверить сейчас нельзя, но ошибки в ней нет.
                    if (
                        !(error instanceof LlmError) ||
                        ['auth', 'model', 'region', 'bad_request'].includes(error.kind)
                    )
                        throw new BadRequestException(
                            llmErrorText(error, PROVIDER_INFO[provider].name, model),
                        );
                    next.protocols[model] = preferredProtocol(model, provider);
                }
            }
            next.models = models;
        }
        let firstModel = next.models[0] ?? null;
        if (!isGateway(provider)) {
            try {
                firstModel = (await this.listedModels(provider, key))[0]?.id ?? null;
            } catch (error) {
                throw new BadRequestException(llmErrorText(error, PROVIDER_INFO[provider].name));
            }
        }

        stored.providers[provider] = next;
        // Первый подключённый провайдер задаёт модель по умолчанию; следующие её не перебивают.
        if (!stored.defaultModel && firstModel)
            stored.defaultModel = { provider, model: firstModel };
        await this.save(stored);
        return this.status();
    }

    /** Выданный OpenAI id приложения — повторный вход идёт с ним, а не новой регистрацией. */
    public async subscriptionClientId(): Promise<null | string> {
        const saved = (await this.load()).providers.openai;
        if (!saved || saved.method !== 'subscription') return null;
        try {
            return (JSON.parse(this.secretOf(saved)) as IChatgptTokens).clientId || null;
        } catch {
            return null;
        }
    }

    /** Подписка ChatGPT вошла — сохраняем токены и почту. */
    public async connectSubscription(
        tokens: IChatgptTokens,
        account: IChatgptAccount,
    ): Promise<void> {
        const stored = await this.load();
        if (!stored.defaultModel)
            stored.defaultModel = { provider: 'openai', model: this.chatgpt.models()[0].id };
        stored.providers.openai = {
            method: 'subscription',
            secret: { enc: encryptWaveSecret(JSON.stringify(tokens), appSecret()) },
            models: [],
            protocols: {},
            wallet: false,
            account,
            connectedAt: new Date().toISOString(),
        };
        await this.save(stored);
    }

    public async disconnect(provider: TAssistantProvider): Promise<IAssistantStatusView> {
        const stored = await this.load();
        delete stored.providers[provider];
        // Модель по умолчанию была у этого провайдера — запоминаем первую из оставшихся, чтобы она не прыгала
        // при следующих подключениях.
        if (stored.defaultModel?.provider === provider) {
            stored.defaultModel = null;
            stored.defaultModel = await this.defaultModel(stored);
        }
        await this.save(stored);
        return this.status();
    }

    /**
     * Проверка до сохранения: модель отвечает и вызывает инструмент. Ключ — новый из окна или сохранённый.
     * Для шлюза заодно — баланс.
     */
    public async test(
        provider: TAssistantProvider,
        input: { key?: string; model: string },
    ): Promise<IAssistantTestResult> {
        const stored = await this.load();
        const saved = stored.providers[provider];
        const model = isGateway(provider) ? cleanModelName(input.model) : input.model.trim();
        let client: ILlmClient;
        let wallet = false;
        let key = '';
        if (provider === 'openai' && !input.key && saved?.method === 'subscription') {
            client = this.chatgpt.client(this.secretOf(saved), (tokens) => this.saveTokens(tokens));
        } else {
            key = input.key?.trim() || (saved?.method === 'key' ? this.secretOf(saved) : '');
            if (!key) throw new BadRequestException(tl('Enter the key.', 'Введите ключ.'));
            checkKeyShape(key);
            if (isGateway(provider)) {
                wallet = provider === 'gptunnel' ? await this.gptunnelWallet(key) : false;
                try {
                    const found = await this.probe(provider, key, model, wallet);
                    return {
                        ok: true,
                        tools: found.tools,
                        message: found.tools ? okText() : noToolsText(),
                        balance: await this.balanceFor(provider, key, wallet).catch(() => null),
                    };
                } catch (error) {
                    return {
                        ok: false,
                        tools: false,
                        message: llmErrorText(error, PROVIDER_INFO[provider].name, model),
                        balance: null,
                    };
                }
            }
            client = this.keyClient(provider, key, model).client;
        }
        try {
            const tools = await ping(client, model);
            return { ok: true, tools, message: tools ? okText() : noToolsText(), balance: null };
        } catch (error) {
            return {
                ok: false,
                tools: false,
                message: llmErrorText(error, PROVIDER_INFO[provider].name, model),
                balance: null,
            };
        }
    }

    /** Пробный вопрос модели шлюза: Claude — сначала форматом Anthropic, не вышло — Chat Completions. */
    private async probe(
        provider: TAssistantGateway,
        key: string,
        model: string,
        wallet: boolean,
    ): Promise<{ protocol: TGatewayProtocol; tools: boolean }> {
        // Claude — сначала форматом Anthropic (у GPTunnel — сначала обычным путём, там приходит стоимость).
        const order: TGatewayProtocol[] =
            preferredProtocol(model, provider) === 'anthropic'
                ? ['anthropic', 'chat']
                : /claude/i.test(model)
                  ? ['chat', 'anthropic']
                  : ['chat'];
        let last: unknown = null;
        for (const protocol of order) {
            try {
                const tools = await ping(
                    this.gatewayClient(provider, key, model, protocol, wallet),
                    model,
                );
                return { protocol, tools };
            } catch (error) {
                last = error;
                // Ключ, деньги, частота — другой формат не поможет.
                if (
                    error instanceof LlmError &&
                    ['auth', 'money', 'rate', 'region'].includes(error.kind)
                )
                    break;
            }
        }
        throw last ?? new LlmError('server', null, 'probe failed');
    }

    private async saveTokens(tokens: IChatgptTokens): Promise<void> {
        const stored = await this.load();
        const saved = stored.providers.openai;
        if (!saved || saved.method !== 'subscription') return;
        saved.secret = { enc: encryptWaveSecret(JSON.stringify(tokens), appSecret()) };
        await this.save(stored);
    }

    // ── Баланс ──

    public async balance(provider: TAssistantProvider): Promise<IAssistantBalanceView | null> {
        const stored = await this.load();
        const saved = stored.providers[provider];
        if (!saved || saved.method !== 'key' || !isGateway(provider)) return null;
        return this.balanceFor(provider, this.secretOf(saved), saved.wallet);
    }

    private async balanceFor(
        provider: TAssistantGateway,
        key: string,
        wallet: boolean,
    ): Promise<IAssistantBalanceView | null> {
        const number = (value: unknown) => {
            const parsed = typeof value === 'string' ? Number(value) : value;
            return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
        };
        if (provider === 'zveno') {
            const data = (
                (await this.getJson('https://api.zveno.ai/v1/credits', {
                    authorization: `Bearer ${key}`,
                })) as { data?: Record<string, unknown> }
            ).data;
            const amount = number(data?.balance);
            if (amount === null) return null;
            return { kind: 'balance', amount, currency: data?.currency === 'USD' ? 'USD' : 'RUB' };
        }
        if (provider === 'gptunnel') {
            const data = (await this.getJson(
                `https://gptunnel.ru/v1/balance${wallet ? '?useWalletBalance=true' : ''}`,
                { authorization: key },
            )) as Record<string, unknown>;
            const amount = number(data.balance);
            return amount === null ? null : { kind: 'balance', amount, currency: 'RUB' };
        }
        const data = (
            (await this.getJson('https://openrouter.ai/api/v1/key', {
                authorization: `Bearer ${key}`,
            })) as { data?: Record<string, unknown> }
        ).data;
        const remaining = number(data?.limit_remaining);
        if (remaining !== null && data?.limit !== null)
            return { kind: 'remaining', amount: remaining, currency: 'USD' };
        const usage = number(data?.usage);
        return usage === null ? null : { kind: 'spent', amount: usage, currency: 'USD' };
    }

    /**
     * GPTunnel: у ключа есть счёт организации и личный счёт. Берём личный, если на счёте организации пусто, а на
     * личном есть деньги, — иначе каждый вопрос упирался бы в «недостаточно средств».
     */
    private async gptunnelWallet(key: string): Promise<boolean> {
        const read = async (wallet: boolean) => {
            const data = (await this.getJson(
                `https://gptunnel.ru/v1/balance${wallet ? '?useWalletBalance=true' : ''}`,
                { authorization: key },
            )) as Record<string, unknown>;
            return typeof data.balance === 'number' ? data.balance : Number(data.balance);
        };
        try {
            const organization = await read(false);
            if (organization > 0) return false;
            const personal = await read(true).catch(() => 0);
            return personal > 0;
        } catch (error) {
            if (error instanceof LlmError && error.kind === 'auth')
                throw new BadRequestException(llmErrorText(error, PROVIDER_INFO.gptunnel.name));
            return false;
        }
    }

    // ── Модель для разговора ──

    public async resolve(ref: IAssistantModelRef): Promise<IResolvedModel> {
        const stored = await this.load();
        const saved = stored.providers[ref.provider];
        if (!saved)
            throw new BadRequestException(
                tl(
                    `${PROVIDER_INFO[ref.provider].name} is not connected. Connect it in the assistant settings or pick another model.`,
                    `${PROVIDER_INFO[ref.provider].name} не подключён. Подключите его в настройках ассистента или выберите другую модель.`,
                ),
            );
        const via = this.viaOf(ref.provider, saved.method);
        if (ref.provider === 'openai' && saved.method === 'subscription') {
            const known = this.chatgpt.models().find((model) => model.id === ref.model);
            return {
                ...ref,
                client: this.chatgpt.client(this.secretOf(saved), (tokens) =>
                    this.saveTokens(tokens),
                ),
                label: known?.name ?? ref.model,
                via,
                estimate: null,
                exactCost: null,
            };
        }
        const key = this.secretOf(saved);
        const price = await this.catalog.price(ref.provider, ref.model, key);
        const estimate = price
            ? (usage: Parameters<typeof costFromPrice>[0]) => costFromPrice(usage, price)
            : null;
        if (isGateway(ref.provider)) {
            const protocol =
                saved.protocols[ref.model] ?? preferredProtocol(ref.model, ref.provider);
            return {
                ...ref,
                client: this.gatewayClient(ref.provider, key, ref.model, protocol, saved.wallet),
                label: ref.model,
                via,
                estimate,
                exactCost:
                    ref.provider === 'zveno'
                        ? (ids) => this.zvenoCost(key, ids)
                        : ref.provider === 'openrouter'
                          ? (ids) => this.openrouterCost(key, ids)
                          : null,
            };
        }
        const resolved = this.keyClient(ref.provider, key, ref.model);
        const label =
            (await this.providerModels(ref.provider, stored).catch(() => [])).find(
                (model) => model.model === ref.model,
            )?.label ?? ref.model;
        return { ...ref, client: resolved.client, label, via, estimate, exactCost: null };
    }

    /**
     * OpenRouter: точная стоимость по номерам генераций (GET /api/v1/generation, total_cost — в долларах). Нужна,
     * когда модель шла форматом Anthropic и сумма не пришла в ответе; появляется через пару секунд после ответа.
     */
    private async openrouterCost(key: string, requestIds: string[]): Promise<ILlmCost | null> {
        let amount = 0;
        for (const id of requestIds) {
            if (!/^gen-[\w-]+$/.test(id)) return null;
            const data = (
                (await this.getJson(
                    `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`,
                    { authorization: `Bearer ${key}` },
                ).catch(() => null)) as { data?: Record<string, unknown> } | null
            )?.data;
            const cost = typeof data?.total_cost === 'number' ? data.total_cost : Number.NaN;
            if (!Number.isFinite(cost) || cost < 0) return null;
            amount += cost;
        }
        return requestIds.length ? { amount, currency: 'USD' } : null;
    }

    /**
     * zveno: точная стоимость ответа в рублях — сумма по всем шагам (GET /v1/generation, поле total_cost). Шлюз
     * считает её после ответа: пока хоть одного шага нет — null, спросим позже.
     */
    private async zvenoCost(key: string, requestIds: string[]): Promise<ILlmCost | null> {
        let amount = 0;
        for (const id of requestIds) {
            const data = (
                (await this.getJson(
                    `https://api.zveno.ai/v1/generation?id=${encodeURIComponent(id)}`,
                    { authorization: `Bearer ${key}` },
                ).catch(() => null)) as { data?: Record<string, unknown> } | null
            )?.data;
            const cost =
                data && data.total_cost !== null && data.total_cost !== ''
                    ? Number(data.total_cost)
                    : NaN;
            if (!Number.isFinite(cost) || cost < 0) return null;
            if (
                typeof data?.currency === 'string' &&
                data.currency &&
                data.currency.toUpperCase() !== 'RUB'
            )
                return null;
            amount += cost;
        }
        return requestIds.length ? { amount, currency: 'RUB' } : null;
    }

    private keyClient(
        provider: TAssistantProvider,
        key: string,
        _model: string,
    ): { client: ILlmClient } {
        if (provider === 'anthropic')
            return {
                client: new AnthropicClient({
                    url: `${ANTHROPIC_URL}/messages`,
                    headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
                }),
            };
        return {
            client: new ResponsesClient({
                url: `${OPENAI_URL}/responses`,
                headers: () => ({ authorization: `Bearer ${key}` }),
            }),
        };
    }

    private gatewayClient(
        provider: TAssistantGateway,
        key: string,
        _model: string,
        protocol: TGatewayProtocol,
        wallet: boolean,
    ): ILlmClient {
        const urls = GATEWAY_URLS[provider];
        if (protocol === 'anthropic')
            return new AnthropicClient({
                url: urls.messages,
                headers: {
                    ...gatewayHeaders(provider, key, 'anthropic'),
                    'anthropic-version': ANTHROPIC_VERSION,
                },
                usageCost: provider === 'openrouter' ? 'USD' : undefined,
            });
        return new ChatCompletionsClient({
            url: urls.chat,
            headers: gatewayHeaders(provider, key, 'chat'),
            extraBody:
                provider === 'gptunnel'
                    ? wallet
                        ? { useWalletBalance: true }
                        : undefined
                    : { stream_options: { include_usage: true } },
            costOf: (usage) => {
                // OpenRouter сообщает стоимость в долларах, GPTunnel и zveno (если пришлёт) — в рублях; иначе —
                // по цене из списка шлюза, а у zveno потом точная — по номеру запроса.
                if (provider === 'openrouter' && typeof usage.cost === 'number')
                    return { amount: usage.cost, currency: 'USD' };
                if (provider === 'gptunnel' && typeof usage.total_cost === 'number')
                    return { amount: usage.total_cost, currency: 'RUB' };
                const zveno = provider === 'zveno' ? Number(usage.cost) : NaN;
                if (usage.cost !== undefined && usage.cost !== null && Number.isFinite(zveno))
                    return { amount: zveno, currency: 'RUB' };
                return null;
            },
        });
    }
}

const okText = () =>
    tl('The model answers and can look at the panel.', 'Модель отвечает и умеет смотреть панель.');

const noToolsText = () =>
    tl(
        'The model answers but does not call tools — the assistant will not be able to look at the panel with it. Pick another model.',
        'Модель отвечает, но не вызывает инструменты — с ней ассистент не сможет смотреть панель. Выберите другую модель.',
    );

/** Пробный вопрос: модель должна вызвать инструмент ping. */
async function ping(client: ILlmClient, model: string): Promise<boolean> {
    const result = await client.round({
        model,
        system: {
            stable: 'Это проверка связи. Вызови инструмент ping один раз и ничего не пиши.',
            dynamic: '',
        },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Проверка: вызови ping.' }] }],
        tools: [PING_TOOL],
        maxOutputTokens: 4096,
        signal: AbortSignal.timeout(90_000),
        onText: () => undefined,
    });
    return result.blocks.some((block) => block.type === 'tool_use' && block.name === 'ping');
}
