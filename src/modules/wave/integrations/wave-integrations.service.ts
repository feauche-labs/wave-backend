import { createHash } from 'node:crypto';

import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { decryptWaveSecret, encryptWaveSecret } from '../wave-env';
import { tl } from '../wave-language';
import { providerErrorText, unreachableText, WaveProviderError } from './wave-integrations.errors';
import {
    emptyIntegrationStatus,
    IWaveIntegrationCredentials,
    IWaveIntegrationSession,
    IWaveIntegrationStatus,
    TWaveIntegration,
    WAVE_INTEGRATIONS,
} from './wave-integrations.types';

/**
 * Wave: подключения внешних сервисов. Доступы лежат в wave_settings зашифрованными (AES-256-GCM, ключ из
 * APP_SECRET) и в браузер не уходят; рядом — что видно в панели (подключён, домены, баланс). Запросы — только на
 * адреса самих сервисов, без переходов по перенаправлениям; ответ не больше 2 МБ, ожидание не дольше 20 секунд.
 */

const KEY_PREFIX = 'integration:';
const TIMEOUT_MS = 20_000;
const MAX_RESPONSE = 2_000_000;

const BASE: Record<Exclude<TWaveIntegration, 'regru'>, string> = {
    dpi: 'https://dpichecker.st/api/v1',
    bschecker: 'https://bsbord.com/v1',
    cloudflare: 'https://api.cloudflare.com/client/v4',
};

interface IStored {
    credentials: { enc: string };
    status: IWaveIntegrationStatus;
}

export const asObject = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

export const asList = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? value.map(asObject) : [];

@Injectable()
export class WaveIntegrationsService {
    constructor(private readonly prisma: PrismaService) {}

    public async list(): Promise<IWaveIntegrationStatus[]> {
        return Promise.all(WAVE_INTEGRATIONS.map((provider) => this.status(provider)));
    }

    public async status(provider: TWaveIntegration): Promise<IWaveIntegrationStatus> {
        return (await this.stored(provider))?.status ?? emptyIntegrationStatus(provider);
    }

    public async connected(provider: TWaveIntegration): Promise<boolean> {
        return (await this.status(provider)).connected;
    }

    /** Доступы и их отпечаток — чтобы заметить, что между чтением и записью подключили другой аккаунт. */
    public async session(provider: TWaveIntegration): Promise<IWaveIntegrationSession> {
        const saved = await this.stored(provider);
        if (!saved) throw new BadRequestException(notConnected(provider));
        const credentials = JSON.parse(
            decryptWaveSecret(saved.credentials.enc, appSecret()),
        ) as IWaveIntegrationCredentials;
        return {
            credentials,
            identity: createHash('sha256').update(JSON.stringify(credentials)).digest('hex'),
        };
    }

    public async identity(provider: TWaveIntegration): Promise<string> {
        return (await this.session(provider)).identity;
    }

    /** Подключить: проверяем доступы у самого сервиса и только потом сохраняем. */
    public async connect(
        provider: TWaveIntegration,
        credentials: IWaveIntegrationCredentials,
    ): Promise<IWaveIntegrationStatus> {
        const filled =
            provider === 'regru'
                ? !!credentials.username && !!credentials.password
                : !!credentials.apiKey;
        if (!filled)
            throw new BadRequestException(
                tl('Fill in the connection details.', 'Заполните данные подключения.'),
            );
        // Ключ уходит в заголовке запроса: русские буквы и пробелы там невозможны — запрос не ушёл бы вовсе, а окно
        // сказало бы «сервис не ответил». Говорим прямо, что вставлено не то.
        if (provider !== 'regru' && !/^[\x21-\x7E]+$/.test(credentials.apiKey ?? ''))
            throw new BadRequestException(
                tl(
                    'This does not look like a key: a key has only Latin letters, digits and signs, without spaces. Copy it again in full.',
                    'Это не похоже на ключ: в ключе только латинские буквы, цифры и знаки, без пробелов и русских букв. Скопируйте его заново целиком.',
                ),
            );
        const status = await this.probe(provider, credentials);
        const value: IStored = {
            credentials: { enc: encryptWaveSecret(JSON.stringify(credentials), appSecret()) },
            status,
        };
        const key = KEY_PREFIX + provider;
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value: value as never },
            update: { value: value as never },
        });
        return status;
    }

    /** Перепроверить сохранённые доступы: баланс, список доменов. */
    public async refresh(provider: TWaveIntegration): Promise<IWaveIntegrationStatus> {
        return this.connect(provider, (await this.session(provider)).credentials);
    }

    public async disconnect(provider: TWaveIntegration): Promise<void> {
        await this.prisma.waveSetting.deleteMany({ where: { key: KEY_PREFIX + provider } });
    }

    /** Свежий баланс из ответа сервиса (запуск, отмена, оценка) — без повторного подключения. */
    public async setBalance(provider: TWaveIntegration, balance: string): Promise<void> {
        const saved = await this.stored(provider);
        if (!saved || saved.status.balance === balance) return;
        const value: IStored = {
            ...saved,
            status: { ...saved.status, balance, checkedAt: new Date().toISOString() },
        };
        await this.prisma.waveSetting.update({
            where: { key: KEY_PREFIX + provider },
            data: { value: value as never },
        });
    }

    /**
     * Запрос к DPI Checker, BS Checker или Cloudflare. session — доступы, прочитанные раньше: если с тех пор
     * подключили другой аккаунт, изменяющий запрос не уходит.
     */
    public async request(
        provider: Exclude<TWaveIntegration, 'regru'>,
        path: string,
        options: {
            body?: unknown;
            idempotency?: string;
            method?: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
            session?: IWaveIntegrationSession;
        } = {},
    ): Promise<Record<string, unknown>> {
        const method = options.method ?? 'GET';
        const session = await this.current(provider, options.session, method !== 'GET');
        const key = session.credentials.apiKey ?? '';
        return this.json(
            BASE[provider] + path,
            {
                method,
                headers: {
                    ...(provider === 'dpi'
                        ? { 'X-API-Key': key }
                        : { Authorization: `Bearer ${key}` }),
                    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                    ...(options.idempotency ? { 'Idempotency-Key': options.idempotency } : {}),
                },
                ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
            },
            provider,
        );
    }

    /** Метод API REG.RU (POST api.reg.ru/api/regru2/<метод>) — ответ answer или ошибка словами. */
    public async reg(
        method: string,
        params: Record<string, unknown>,
        session?: IWaveIntegrationSession,
    ): Promise<Record<string, unknown>> {
        const current = await this.current('regru', session, method !== 'service/get_list');
        const data = await this.json(
            `https://api.reg.ru/api/regru2/${method}`,
            { method: 'POST', body: regBody(current.credentials, params) },
            'regru',
        );
        if (data.result !== 'success')
            throw new WaveProviderError(
                tl(
                    'REG.RU refused the operation. Check access to the domain and the API permissions.',
                    'REG.RU отклонил операцию. Проверьте доступ к домену и права API.',
                ),
                null,
                typeof data.error_code === 'string' ? data.error_code : null,
            );
        const answer = asObject(data.answer);
        const failed = asList(answer.domains).some(
            (row) => row.result === 'error' || row.error_code || row.error_text,
        );
        if (failed)
            throw new WaveProviderError(
                tl(
                    'REG.RU refused the operation for the domain. The record is not confirmed; check the domain and the API permissions.',
                    'REG.RU отклонил операцию для домена. Запись не подтверждена; проверьте домен и права API.',
                ),
                null,
            );
        return answer;
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private async stored(provider: TWaveIntegration): Promise<IStored | null> {
        const row = await this.prisma.waveSetting.findUnique({
            where: { key: KEY_PREFIX + provider },
        });
        const value = asObject(row?.value);
        const credentials = asObject(value.credentials);
        if (typeof credentials.enc !== 'string') return null;
        return {
            credentials: { enc: credentials.enc },
            status: value.status as IWaveIntegrationStatus,
        };
    }

    /** Доступы для запроса; для изменяющего — те же, что были прочитаны раньше, иначе отказ. */
    private async current(
        provider: TWaveIntegration,
        session: IWaveIntegrationSession | undefined,
        changing: boolean,
    ): Promise<IWaveIntegrationSession> {
        if (!session) return this.session(provider);
        if (changing && (await this.identity(provider)) !== session.identity)
            throw new BadRequestException(
                tl(
                    'The connection has changed. Repeat the action from the refreshed page.',
                    'Подключение изменилось. Повторите действие из обновлённой страницы.',
                ),
            );
        return session;
    }

    /** Ответ сервиса как объект; ошибка — словами панели, с кодом сервиса для фоновых задач. */
    public async json(
        url: string,
        init: RequestInit,
        provider: TWaveIntegration,
    ): Promise<Record<string, unknown>> {
        let response: Response;
        try {
            response = await fetch(url, {
                ...init,
                redirect: 'error',
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
        } catch {
            throw new WaveProviderError(unreachableText(provider), null);
        }
        if (!response.ok) {
            // Тело ошибки небольшое: {"error":"…","code":"…","retry_after":…}; не JSON (шлюз) — только статус.
            const raw = asObject(await response.json().catch(() => null));
            // Код ошибки: у DPI Checker — code, у BS Checker — error.code, у Cloudflare — errors[0].code.
            const nested = asObject(raw.error).code ?? asList(raw.errors)[0]?.code;
            const code =
                typeof raw.code === 'string'
                    ? raw.code
                    : typeof nested === 'string' || typeof nested === 'number'
                      ? String(nested)
                      : null;
            const header = Number(response.headers.get('retry-after'));
            const retryAfter = Number.isFinite(Number(raw.retry_after))
                ? Number(raw.retry_after)
                : Number.isFinite(header) && header > 0
                  ? header
                  : null;
            throw new WaveProviderError(
                providerErrorText(provider, response.status, code, retryAfter),
                response.status,
                code,
            );
        }
        try {
            const text = await readLimited(response);
            const parsed: unknown = JSON.parse(text);
            return Array.isArray(parsed) ? { items: parsed } : asObject(parsed);
        } catch {
            throw new WaveProviderError(unreachableText(provider), response.status);
        }
    }

    /** Проверка доступов у сервиса: баланс (DPI, BS) или домены аккаунта (Cloudflare, REG.RU). */
    private async probe(
        provider: TWaveIntegration,
        credentials: IWaveIntegrationCredentials,
    ): Promise<IWaveIntegrationStatus> {
        const status: IWaveIntegrationStatus = {
            ...emptyIntegrationStatus(provider),
            connected: true,
            checkedAt: new Date().toISOString(),
        };
        const key = credentials.apiKey ?? '';
        try {
            if (provider === 'bschecker') {
                const data = await this.json(
                    `${BASE.bschecker}/account`,
                    { headers: { Authorization: `Bearer ${key}` } },
                    provider,
                );
                const total = data.balance_total;
                if (typeof total !== 'number' || !Number.isFinite(total)) throw new Error('format');
                // 1 Cred = 1 копейка; баланс показываем в Cred, как в самом BS Checker.
                status.balance = String(total);
            } else if (provider === 'dpi') {
                const data = await this.json(
                    `${BASE.dpi}/profile`,
                    { headers: { 'X-API-Key': key } },
                    provider,
                );
                const profile =
                    data.data && typeof data.data === 'object' ? asObject(data.data) : data;
                const raw =
                    profile.balance ??
                    profile.usd_balance ??
                    profile.balance_usd ??
                    profile.available_balance;
                const valid =
                    (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) ||
                    (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw));
                if (!valid) throw new Error('format');
                status.balance = String(raw);
            } else if (provider === 'cloudflare') {
                for (let page = 1, pages = 1; page <= pages; page++) {
                    const data = await this.json(
                        `${BASE.cloudflare}/zones?per_page=50&page=${page}`,
                        { headers: { Authorization: `Bearer ${key}` } },
                        provider,
                    );
                    if (data.success !== true || !Array.isArray(data.result))
                        throw new Error('format');
                    status.domains.push(
                        ...asList(data.result)
                            .map((zone) => String(zone.name ?? ''))
                            .filter(Boolean),
                    );
                    pages = Number(asObject(data.result_info).total_pages ?? 1);
                    if (!Number.isFinite(pages) || pages > 100) throw new Error('format');
                }
            } else {
                const data = await this.json(
                    'https://api.reg.ru/api/regru2/service/get_list',
                    { method: 'POST', body: regBody(credentials, { servtype: 'domain' }) },
                    provider,
                );
                if (data.result !== 'success' || !Array.isArray(asObject(data.answer).services))
                    throw new WaveProviderError(
                        tl(
                            'REG.RU did not accept the login or the API password. Check them in the REG.RU account and allow API access from the panel server address.',
                            'REG.RU не принял логин или пароль API. Проверьте их в личном кабинете REG.RU и разрешите доступ к API с адреса сервера панели.',
                        ),
                        null,
                    );
                status.domains = asList(asObject(data.answer).services)
                    .map((service) => String(service.dname ?? ''))
                    .filter(Boolean);
            }
        } catch (error) {
            if (error instanceof WaveProviderError) throw error;
            throw new WaveProviderError(unreachableText(provider), null);
        }
        return status;
    }
}

const appSecret = (): string => {
    const value = process.env.APP_SECRET;
    if (!value) throw new BadRequestException('APP_SECRET is not set');
    return value;
};

const notConnected = (provider: TWaveIntegration) =>
    tl(
        `Connect ${provider === 'regru' ? 'REG.RU' : 'the service'} first.`,
        'Сначала подключите сервис.',
    );

const regBody = (credentials: IWaveIntegrationCredentials, params: Record<string, unknown>) =>
    new URLSearchParams({
        username: credentials.username ?? '',
        password: credentials.password ?? '',
        input_format: 'json',
        output_format: 'json',
        io_encoding: 'utf8',
        input_data: JSON.stringify(params),
    });

/** Тело ответа не больше 2 МБ — чужой сервис не забьёт память панели. */
export async function readLimited(response: Response): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > MAX_RESPONSE) throw new Error('too large');
            chunks.push(chunk.value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks).toString('utf8');
}
