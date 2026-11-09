import { Injectable, Logger } from '@nestjs/common';

import { ILlmCost, ILlmUsage } from './llm/llm.types';
import { GATEWAY_URLS, TAssistantProvider } from './wave-assistant.providers';

/** Цена модели за один токен. */
export interface IModelPrice {
    currency: 'RUB' | 'USD';
    input: number;
    output: number;
    cacheRead: null | number;
    cacheWrite: null | number;
}

/** Модель из каталога: название, цена, умеет ли вызывать инструменты. */
export interface ICatalogModel {
    id: string;
    name: string;
    price: IModelPrice | null;
    /** null — неизвестно. */
    tools: boolean | null;
    released: null | string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;

interface ICached<T> {
    at: number;
    value: T;
}

/** Стоимость по цене за токен: свежий ввод, чтение и запись кэша, вывод. */
export function costFromPrice(usage: ILlmUsage, price: IModelPrice): ILlmCost {
    const fresh = Math.max(0, usage.input - usage.cacheRead - usage.cacheWrite);
    const amount =
        fresh * price.input +
        usage.cacheRead * (price.cacheRead ?? price.input) +
        usage.cacheWrite * (price.cacheWrite ?? price.input) +
        usage.output * price.output;
    return { amount, currency: price.currency };
}

const num = (value: unknown): null | number => {
    const parsed = typeof value === 'string' ? Number(value) : value;
    return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

/**
 * Каталог моделей и цен. Для OpenAI и Anthropic — открытая база models.dev (её же берёт opencode): цена за
 * миллион токенов и умеет ли модель инструменты. Для шлюзов — их собственные списки (цены в ₽ у zveno, в $ у
 * OpenRouter). Всё кэшируется на сутки; сбой — без цены, ответ работает и так.
 */
@Injectable()
export class WaveAssistantCatalogService {
    private readonly logger = new Logger(WaveAssistantCatalogService.name);
    private modelsDev: ICached<Record<string, ICatalogModel[]>> | null = null;
    private gateways = new Map<string, ICached<ICatalogModel[]>>();
    private loading = new Map<string, Promise<unknown>>();

    /** Модели OpenAI или Anthropic из models.dev. */
    public async known(provider: 'anthropic' | 'openai'): Promise<ICatalogModel[]> {
        const catalog = await this.loadModelsDev();
        return catalog[provider] ?? [];
    }

    /** Цена модели: у шлюзов — из их списка, у OpenAI и Anthropic — из models.dev. */
    public async price(
        provider: TAssistantProvider,
        model: string,
        key?: string,
    ): Promise<IModelPrice | null> {
        try {
            if (provider === 'openai' || provider === 'anthropic') {
                const list = await this.known(provider);
                return list.find((item) => item.id === model)?.price ?? null;
            }
            const list = await this.gateway(provider, model, key);
            return list.find((item) => item.id === model)?.price ?? null;
        } catch (error) {
            this.logger.debug(`price ${provider}/${model}: ${String(error)}`);
            return null;
        }
    }

    /** Модель шлюза из его списка (умеет ли инструменты); null — список недоступен. */
    public async gatewayModel(provider: TAssistantProvider, model: string, key?: string) {
        try {
            const list = await this.gateway(provider, model, key);
            return list.find((item) => item.id === model) ?? null;
        } catch {
            return null;
        }
    }

    private async gateway(
        provider: TAssistantProvider,
        model: string,
        key?: string,
    ): Promise<ICatalogModel[]> {
        // zveno ищет по названию (весь список — почти полмегабайта), остальные отдают список целиком.
        const cacheKey = provider === 'zveno' ? `zveno:${model}` : provider;
        const cached = this.gateways.get(cacheKey);
        if (cached && Date.now() - cached.at < DAY_MS) return cached.value;
        const value = await this.once(cacheKey, async () => {
            if (provider === 'zveno') {
                // Полное имя со «/» поиск zveno не находит («x-ai/grok-4.5» — пусто), хвост («grok-4.5») —
                // находит; точное совпадение имени отбирается ниже.
                const search = model.slice(model.lastIndexOf('/') + 1) || model;
                const url = `${GATEWAY_URLS.zveno.models}?search=${encodeURIComponent(search)}&per_page=100`;
                return parseOpenRouterLike(await getJson(url), 'RUB');
            }
            if (provider === 'openrouter')
                return parseOpenRouterLike(await getJson(GATEWAY_URLS.openrouter.models), 'USD');
            if (provider === 'gptunnel' && key)
                return parseGptunnel(
                    await getJson(GATEWAY_URLS.gptunnel.models, { authorization: key }),
                );
            return [];
        });
        this.gateways.set(cacheKey, { at: Date.now(), value });
        return value;
    }

    private async loadModelsDev(): Promise<Record<string, ICatalogModel[]>> {
        if (this.modelsDev && Date.now() - this.modelsDev.at < DAY_MS) return this.modelsDev.value;
        try {
            const value = await this.once('models.dev', async () =>
                parseModelsDev(await getJson('https://models.dev/api.json')),
            );
            this.modelsDev = { at: Date.now(), value };
        } catch (error) {
            this.logger.warn(`models.dev: ${String(error)}`);
            // Каталог недоступен — пробуем снова не раньше чем через час.
            this.modelsDev = {
                at: Date.now() - DAY_MS + 60 * 60 * 1000,
                value: this.modelsDev?.value ?? {},
            };
        }
        return this.modelsDev.value;
    }

    /** Один запрос на ключ за раз: параллельные вопросы ждут тот же ответ. */
    private once<T>(key: string, run: () => Promise<T>): Promise<T> {
        const pending = this.loading.get(key) as Promise<T> | undefined;
        if (pending) return pending;
        const promise = run().finally(() => this.loading.delete(key));
        this.loading.set(key, promise);
        return promise;
    }
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'Wave', ...headers },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
}

/** models.dev: { провайдер: { models: { id: { name, cost: { input, output, cache_read, cache_write }, tool_call } } } } — цены за миллион. */
export function parseModelsDev(raw: unknown): Record<string, ICatalogModel[]> {
    const result: Record<string, ICatalogModel[]> = {};
    if (!raw || typeof raw !== 'object') return result;
    for (const provider of ['openai', 'anthropic']) {
        const models = (
            (raw as Record<string, unknown>)[provider] as Record<string, unknown> | undefined
        )?.models as Record<string, Record<string, unknown>> | undefined;
        if (!models) continue;
        result[provider] = Object.entries(models).map(([id, model]) => {
            const cost = (model.cost ?? {}) as Record<string, unknown>;
            const input = num(cost.input);
            const output = num(cost.output);
            return {
                id: typeof model.id === 'string' ? model.id : id,
                name: typeof model.name === 'string' ? model.name : id,
                price:
                    input !== null && output !== null
                        ? {
                              currency: 'USD',
                              input: input / 1e6,
                              output: output / 1e6,
                              cacheRead:
                                  num(cost.cache_read) !== null
                                      ? (num(cost.cache_read) as number) / 1e6
                                      : null,
                              cacheWrite:
                                  num(cost.cache_write) !== null
                                      ? (num(cost.cache_write) as number) / 1e6
                                      : null,
                          }
                        : null,
                tools: typeof model.tool_call === 'boolean' ? model.tool_call : null,
                released: typeof model.release_date === 'string' ? model.release_date : null,
            };
        });
    }
    return result;
}

/** Список в духе OpenRouter (у zveno такой же): pricing — цена за токен строками, supported_parameters. */
export function parseOpenRouterLike(raw: unknown, currency: 'RUB' | 'USD'): ICatalogModel[] {
    const data = (raw as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    return data
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => {
            const pricing = (item.pricing ?? {}) as Record<string, unknown>;
            const input = num(pricing.prompt);
            const output = num(pricing.completion);
            const params = Array.isArray(item.supported_parameters)
                ? item.supported_parameters
                : null;
            return {
                id: String(item.id ?? ''),
                name: typeof item.name === 'string' ? item.name : String(item.id ?? ''),
                price:
                    input !== null && output !== null
                        ? {
                              currency,
                              input,
                              output,
                              cacheRead: num(pricing.input_cache_read),
                              cacheWrite: num(pricing.input_cache_write),
                          }
                        : null,
                tools: params ? params.includes('tools') : null,
                released: null,
            };
        });
}

/** GPTunnel: cost_context / cost_completion — рубли за тысячу токенов (как на странице цен). */
export function parseGptunnel(raw: unknown): ICatalogModel[] {
    const data = (raw as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    return data
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => {
            const input = num(item.cost_context);
            const output = num(item.cost_completion);
            return {
                id: String(item.id ?? ''),
                name: typeof item.title === 'string' ? item.title : String(item.id ?? ''),
                price:
                    input !== null && output !== null
                        ? {
                              currency: 'RUB',
                              input: input / 1000,
                              output: output / 1000,
                              cacheRead: null,
                              cacheWrite: null,
                          }
                        : null,
                tools: null,
                released: null,
            };
        });
}
