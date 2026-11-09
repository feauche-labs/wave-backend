import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';

import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { tl } from '../wave-language';
import { ILlmClient, LlmError } from './llm/llm.types';
import { ResponsesClient } from './llm/responses.client';

/**
 * Подписка ChatGPT — официальный «Sign in with ChatGPT» OpenAI (с 29.09.2026, им же пользуется opencode).
 * Вход — OAuth с PKCE. OpenAI возвращает браузер только на 127.0.0.1 (компьютер владельца, не сервер), поэтому
 * владелец вставляет в панель адрес из строки браузера, а код меняет на токены уже сервер (verifier у него).
 * Запросы — в обычный OpenAI Responses с токеном подписки: store: false, поток, без предела длины ответа.
 */

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const SCOPE_DIRECT = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${SCOPE_DIRECT}`;
const RESOURCE = 'https://api.openai.com/v1';
const REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback';
const HOST_ID_KEY = 'assistant:host-id';
const LOGIN_TTL_MS = 10 * 60 * 1000;
/** Обновляем доступ заранее: за 5 минут до конца часа. */
const REFRESH_EARLY_MS = 5 * 60 * 1000;
/** Страница остатка лимита подписки у ChatGPT. */
export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';

export interface IChatgptTokens {
    access: string;
    refresh: string;
    /** Когда кончится доступ (ISO). */
    expiresAt: string;
    /** Выданный OpenAI идентификатор приложения (oaiapp_…) — при повторном входе используется он. */
    clientId: string;
}

export interface IChatgptAccount {
    email: null | string;
    plan: null | string;
}

interface ILogin {
    state: string;
    nonce: string;
    verifier: string;
    clientId: string;
    createdAt: number;
}

/** Модели по подписке (OpenAI отключил синхронизацию списка — так же жёстким списком делает opencode). */
const SUBSCRIPTION_MODELS = [
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
];

const base64url = (buffer: Buffer) => buffer.toString('base64url');

@Injectable()
export class WaveAssistantChatgptService {
    private readonly logger = new Logger(WaveAssistantChatgptService.name);
    private logins = new Map<string, ILogin>();
    private refreshing: null | Promise<IChatgptTokens> = null;
    private jwks: null | { at: number; keys: Record<string, unknown>[] } = null;

    constructor(private readonly prisma: PrismaService) {}

    public models(): { id: string; name: string }[] {
        return SUBSCRIPTION_MODELS;
    }

    /** Постоянный идентификатор этой установки панели для OpenAI (urn:uuid:…), заводится один раз. */
    private async hostId(): Promise<string> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: HOST_ID_KEY } });
        if (typeof row?.value === 'string') return row.value;
        const value = `urn:uuid:${randomUUID()}`;
        await this.prisma.waveSetting.upsert({
            where: { key: HOST_ID_KEY },
            create: { key: HOST_ID_KEY, value },
            update: { value },
        });
        return value;
    }

    /**
     * Начать вход: ссылка на страницу OpenAI. clientId — выданный раньше (повторный вход), иначе регистрация.
     */
    public async start(
        clientId: null | string,
    ): Promise<{ loginId: string; url: string; expiresAt: string }> {
        this.forgetOld();
        const verifier = base64url(randomBytes(32));
        const login: ILogin = {
            state: base64url(randomBytes(32)),
            nonce: base64url(randomBytes(32)),
            verifier,
            clientId: clientId ?? REGISTRATION_CLIENT,
            createdAt: Date.now(),
        };
        const loginId = randomUUID();
        this.logins.set(loginId, login);
        const params = new URLSearchParams({
            client_id: login.clientId,
            ...(clientId ? {} : { agent_name_hint: 'Wave' }),
            ext_agent_host_id: await this.hostId(),
            response_type: 'code',
            redirect_uri: REDIRECT_URI,
            scope: SCOPE,
            resource: RESOURCE,
            state: login.state,
            nonce: login.nonce,
            code_challenge_method: 'S256',
            code_challenge: base64url(createHash('sha256').update(verifier).digest()),
        });
        return {
            loginId,
            url: `${AUTHORIZE_URL}?${params.toString().replace(/\+/g, '%20')}`,
            expiresAt: new Date(login.createdAt + LOGIN_TTL_MS).toISOString(),
        };
    }

    /** Закончить вход: адрес из строки браузера → код → токены. */
    public async finish(
        loginId: string,
        pasted: string,
    ): Promise<{ account: IChatgptAccount; tokens: IChatgptTokens }> {
        this.forgetOld();
        const login = this.logins.get(loginId);
        if (!login)
            throw new BadRequestException(
                tl(
                    'The login link has expired. Press «Open the login page» again.',
                    'Ссылка для входа устарела. Нажмите «Открыть страницу входа» ещё раз.',
                ),
            );
        const callback = parseCallback(pasted);
        if (callback.error)
            throw new BadRequestException(
                tl(
                    `ChatGPT refused the login: ${callback.error}`,
                    `ChatGPT отказал во входе: ${callback.error}`,
                ),
            );
        if (!callback.code)
            throw new BadRequestException(
                tl(
                    'There is no login code in the pasted address. Copy the whole address from the browser bar after the login.',
                    'Во вставленном адресе нет кода входа. Скопируйте адрес из строки браузера целиком — после входа.',
                ),
            );
        if (callback.state && callback.state !== login.state)
            throw new BadRequestException(
                tl(
                    'This address is from another login attempt. Press «Open the login page» again.',
                    'Этот адрес — от другой попытки входа. Нажмите «Открыть страницу входа» ещё раз.',
                ),
            );
        // Код одноразовый — попытку забываем сразу.
        this.logins.delete(loginId);
        const clientId = callback.clientId ?? login.clientId;
        if (clientId === REGISTRATION_CLIENT)
            throw new BadRequestException(
                tl(
                    'The address has no application id. Copy the whole address from the browser bar.',
                    'В адресе нет идентификатора приложения. Скопируйте адрес из строки браузера целиком.',
                ),
            );
        const response = await this.tokenRequest({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: callback.code,
            code_verifier: login.verifier,
            redirect_uri: REDIRECT_URI,
            resource: RESOURCE,
        });
        const scope = typeof response.scope === 'string' ? response.scope : '';
        if (scope && !scope.split(' ').includes(SCOPE_DIRECT))
            throw new BadRequestException(
                tl(
                    'ChatGPT did not allow using the subscription. A ChatGPT Plus or Pro plan is needed.',
                    'ChatGPT не разрешил пользоваться подпиской. Нужна подписка ChatGPT Plus или Pro.',
                ),
            );
        const claims = await this.verifyIdToken(response.id_token, clientId, login.nonce);
        return {
            tokens: this.tokensOf(response, clientId),
            account: {
                email: typeof claims.email === 'string' ? claims.email : null,
                plan: null,
            },
        };
    }

    /** Клиент для разговора: доступ обновляется сам, новые токены сохраняются через persist. */
    public client(secret: string, persist: (tokens: IChatgptTokens) => Promise<void>): ILlmClient {
        let tokens = JSON.parse(secret) as IChatgptTokens;
        return new ResponsesClient({
            url: `${RESOURCE}/responses`,
            noMaxOutput: true,
            headers: async () => {
                tokens = await this.fresh(tokens, persist);
                return { authorization: `Bearer ${tokens.access}` };
            },
        });
    }

    /** Доступ живёт час: обновляем заранее; обновления по одному — refresh-токен одноразовый. */
    private async fresh(
        tokens: IChatgptTokens,
        persist: (tokens: IChatgptTokens) => Promise<void>,
    ): Promise<IChatgptTokens> {
        if (Date.parse(tokens.expiresAt) - Date.now() > REFRESH_EARLY_MS) return tokens;
        if (this.refreshing) return this.refreshing;
        this.refreshing = (async () => {
            try {
                const response = await this.tokenRequest({
                    grant_type: 'refresh_token',
                    client_id: tokens.clientId,
                    refresh_token: tokens.refresh,
                    resource: RESOURCE,
                });
                const next = this.tokensOf(response, tokens.clientId, tokens.refresh);
                await persist(next);
                return next;
            } catch (error) {
                if (error instanceof BadRequestException)
                    throw new LlmError('auth', 401, 'chatgpt refresh failed: login again');
                throw error;
            } finally {
                this.refreshing = null;
            }
        })();
        return this.refreshing;
    }

    private tokensOf(
        response: Record<string, unknown>,
        clientId: string,
        previousRefresh?: string,
    ): IChatgptTokens {
        const access = typeof response.access_token === 'string' ? response.access_token : '';
        const refresh =
            typeof response.refresh_token === 'string'
                ? response.refresh_token
                : (previousRefresh ?? '');
        if (!access || !refresh)
            throw new BadRequestException(
                tl('ChatGPT did not return access.', 'ChatGPT не выдал доступ.'),
            );
        const expiresIn = typeof response.expires_in === 'number' ? response.expires_in : 3600;
        return {
            access,
            refresh,
            clientId,
            expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        };
    }

    private async tokenRequest(form: Record<string, string>): Promise<Record<string, unknown>> {
        let response: Response;
        try {
            response = await fetch(TOKEN_URL, {
                method: 'POST',
                headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                    accept: 'application/json',
                },
                body: new URLSearchParams(form).toString(),
                signal: AbortSignal.timeout(30_000),
            });
        } catch (error) {
            this.logger.warn(`ChatGPT token: ${String(error)}`);
            throw new LlmError('network', null, String(error));
        }
        const text = await response.text();
        let data: Record<string, unknown> = {};
        try {
            data = JSON.parse(text) as Record<string, unknown>;
        } catch {
            // не JSON
        }
        if (!response.ok) {
            const code = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
            this.logger.warn(`ChatGPT token ${form.grant_type}: ${code} ${text.slice(0, 300)}`);
            throw new BadRequestException(
                tl(
                    `ChatGPT did not accept the login (${code}). Start the login again.`,
                    `ChatGPT не принял вход (${code}). Начните вход заново.`,
                ),
            );
        }
        return data;
    }

    /** Проверка ID-токена: подпись по ключам OpenAI, издатель, получатель, срок, nonce. */
    private async verifyIdToken(
        token: unknown,
        clientId: string,
        nonce: string,
    ): Promise<Record<string, unknown>> {
        if (typeof token !== 'string') return {};
        const [headerPart, payloadPart, signaturePart] = token.split('.');
        if (!headerPart || !payloadPart || !signaturePart) return {};
        const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as Record<
            string,
            unknown
        >;
        const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as Record<
            string,
            unknown
        >;
        const keys = await this.loadJwks();
        const jwk =
            keys.find((key) => key.kid === header.kid) ?? (keys.length === 1 ? keys[0] : undefined);
        const valid =
            !!jwk &&
            header.alg === 'RS256' &&
            verify(
                'RSA-SHA256',
                Buffer.from(`${headerPart}.${payloadPart}`),
                createPublicKey({ key: jwk as never, format: 'jwk' }),
                Buffer.from(signaturePart, 'base64url'),
            );
        const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        const expired = typeof claims.exp === 'number' && claims.exp * 1000 < Date.now() - 60_000;
        if (
            !valid ||
            claims.iss !== ISSUER ||
            !audience.includes(clientId) ||
            expired ||
            claims.nonce !== nonce
        )
            throw new BadRequestException(
                tl(
                    'ChatGPT login check failed. Start the login again.',
                    'Проверка входа ChatGPT не прошла. Начните вход заново.',
                ),
            );
        return claims;
    }

    private async loadJwks(): Promise<Record<string, unknown>[]> {
        if (this.jwks && Date.now() - this.jwks.at < 60 * 60 * 1000) return this.jwks.keys;
        const response = await fetch(JWKS_URL, { signal: AbortSignal.timeout(20_000) });
        const data = (await response.json()) as { keys?: Record<string, unknown>[] };
        this.jwks = { at: Date.now(), keys: Array.isArray(data.keys) ? data.keys : [] };
        return this.jwks.keys;
    }

    private forgetOld() {
        const now = Date.now();
        for (const [id, login] of this.logins)
            if (now - login.createdAt > LOGIN_TTL_MS) this.logins.delete(id);
    }
}

/**
 * Что вставил владелец: адрес целиком (http://127.0.0.1:1455/auth/callback?code=…&state=…&client_id=…), его
 * часть после «?» или только код.
 */
export function parseCallback(raw: string): {
    clientId: null | string;
    code: null | string;
    error: null | string;
    state: null | string;
} {
    const text = raw.trim();
    const query = text.includes('?')
        ? text.slice(text.indexOf('?') + 1)
        : text.includes('=')
          ? text
          : '';
    if (!query) {
        const code = /^[\w.~-]{10,}$/.test(text) ? text : null;
        return { clientId: null, code, error: null, state: null };
    }
    const params = new URLSearchParams(query.split('#')[0]);
    return {
        clientId: params.get('client_id'),
        code: params.get('code'),
        error: params.get('error_description') ?? params.get('error'),
        state: params.get('state'),
    };
}
