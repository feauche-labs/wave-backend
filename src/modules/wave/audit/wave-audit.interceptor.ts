import { Request } from 'express';
import { Observable, tap } from 'rxjs';

import {
    CallHandler,
    ExecutionContext,
    HttpException,
    Injectable,
    NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { WaveAuditService } from './wave-audit.service';

/** Ключ метаданных @ApiOperation (DECORATORS.API_OPERATION в @nestjs/swagger) — там описание действия. */
const API_OPERATION_KEY = 'swagger/apiOperation';

/** Свои действия Wave — у них нет описания из справочника Remnawave. */
const WAVE_ACTIONS: { action: string; method: string; path: RegExp }[] = [
    { method: 'PUT', path: /^\/api\/wave\/settings\/env$/, action: 'Changed panel settings' },
    {
        method: 'POST',
        path: /^\/api\/wave\/settings\/telegram\/test$/,
        action: 'Sent a test Telegram message',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/settings\/webhook\/test$/,
        action: 'Sent a test webhook event',
    },
    { method: 'POST', path: /^\/api\/wave\/backups$/, action: 'Created a backup' },
    {
        method: 'PUT',
        path: /^\/api\/wave\/backups\/settings$/,
        action: 'Changed the backup schedule',
    },
    { method: 'POST', path: /^\/api\/wave\/backups\/upload$/, action: 'Uploaded a backup' },
    { method: 'POST', path: /^\/api\/wave\/backups\/[^/]+\/link$/, action: 'Downloaded a backup' },
    {
        method: 'POST',
        path: /^\/api\/wave\/backups\/[^/]+\/restore$/,
        action: 'Restored the panel from a backup',
    },
    { method: 'DELETE', path: /^\/api\/wave\/backups\/[^/]+$/, action: 'Deleted a backup' },
    {
        method: 'PUT',
        path: /^\/api\/wave\/admin\/credentials$/,
        action: 'Changed the login or password',
    },
    { method: 'PUT', path: /^\/api\/wave\/setup\/done$/, action: 'Finished the first setup' },
    {
        method: 'POST',
        path: /^\/api\/wave\/incidents\/[^/]+\/close$/,
        action: 'Closed a node event',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/incidents\/actions\/delete-resolved$/,
        action: 'Deleted finished node events',
    },
    { method: 'DELETE', path: /^\/api\/wave\/incidents\/[^/]+$/, action: 'Deleted a node event' },
    {
        method: 'PUT',
        path: /^\/api\/wave\/monitoring\/settings$/,
        action: 'Changed monitoring settings',
    },
    { method: 'PUT', path: /^\/api\/wave\/nodes\/folders$/, action: 'Changed node folders' },
    {
        method: 'PUT',
        path: /^\/api\/wave\/nodes\/[^/]+\/monitoring$/,
        action: 'Changed node thresholds',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/nodes\/[^/]+\/maintenance$/,
        action: 'Put a node under maintenance',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/nodes\/[^/]+\/maintenance$/,
        action: 'Ended node maintenance',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/nodes\/[^/]+\/whitelist$/,
        action: 'Changed the whitelist mark of a node',
    },
    { method: 'POST', path: /^\/api\/wave\/nodes\/[^/]+\/reserve$/, action: 'Added a reserve IP' },
    {
        method: 'POST',
        path: /^\/api\/wave\/nodes\/[^/]+\/reserve\/remove$/,
        action: 'Removed a reserve IP',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/nodes\/[^/]+\/reserve\/order$/,
        action: 'Changed the order of reserve IPs',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/nodes\/[^/]+\/reserve\/switch$/,
        action: 'Switched a node to a reserve IP',
    },
    { method: 'PUT', path: /^\/api\/wave\/scenarios$/, action: 'Changed scenarios' },
    {
        method: 'PUT',
        path: /^\/api\/wave\/scenarios\/nodes\/[^/]+$/,
        action: 'Changed node scenario rules',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/scenarios\/nodes\/[^/]+$/,
        action: 'Removed node scenario rules',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/scenarios\/runs\/[^/]+\/restore$/,
        action: 'Restored hosts after a scenario',
    },
    { method: 'POST', path: /^\/api\/wave\/billing\/items$/, action: 'Added a payment' },
    { method: 'PUT', path: /^\/api\/wave\/billing\/items\/[^/]+$/, action: 'Changed a payment' },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/billing\/items\/[^/]+$/,
        action: 'Deleted a payment',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/billing\/items\/[^/]+\/archive$/,
        action: 'Moved a payment to or from the archive',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/billing\/items\/[^/]+\/extend$/,
        action: 'Extended a payment',
    },
    {
        method: 'PATCH',
        path: /^\/api\/wave\/billing\/payments\/[^/]+$/,
        action: 'Changed a payment record',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/billing\/payments\/[^/]+$/,
        action: 'Undid a payment extension',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/[^/]+\/connect$/,
        action: 'Connected an integration',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/integrations\/[^/]+$/,
        action: 'Disconnected an integration',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/dns\/apply$/,
        action: 'Changed a DNS record',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/integrations\/dns\/auto$/,
        action: 'Changed automatic replacement of a DNS record',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/dpi\/checks$/,
        action: 'Started a DPI check',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/dpi\/checks\/[^/]+\/cancel$/,
        action: 'Cancelled a DPI check',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/integrations\/dpi\/schedule$/,
        action: 'Changed the DPI check schedule',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/integrations\/dpi\/key-user$/,
        action: 'Changed the user for VLESS keys',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/dpi\/tools\/probe$/,
        action: 'Started a subnet probe',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/bschecker\/runs\/[^/]+\/execute$/,
        action: 'Started a BS Checker check',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/integrations\/bschecker\/changes\/[^/]+\/execute$/,
        action: 'Changed the exits of a BS Checker point',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/sites$/,
        action: 'Changed own sites',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/subscription\/response-headers\/disabled$/,
        action: 'Changed disabled subscription response headers',
    },
    { method: 'POST', path: /^\/api\/wave\/integrations\/domains$/, action: 'Added domains' },
    {
        method: 'PATCH',
        path: /^\/api\/wave\/integrations\/domains\/[^/]+$/,
        action: 'Changed domain check',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/integrations\/domains\/[^/]+$/,
        action: 'Removed a domain',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/billing\/import$/,
        action: 'Imported payments from node billing',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/billing\/providers\/[^/]+\/note$/,
        action: 'Changed a provider note',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/billing\/providers\/[^/]+\/icon$/,
        action: 'Updated a provider icon',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/providers\/[^/]+$/,
        action: 'Connected an assistant provider',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/assistant\/providers\/[^/]+$/,
        action: 'Disconnected an assistant provider',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/chatgpt\/finish$/,
        action: 'Connected the ChatGPT subscription to the assistant',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/assistant\/default-model$/,
        action: 'Changed the assistant default model',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/assistant\/web$/,
        action: 'Changed whether the assistant may open websites',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/articles$/,
        action: 'Created a knowledge base article',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/assistant\/knowledge\/articles\/[^/]+$/,
        action: 'Changed a knowledge base article',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/assistant\/knowledge\/articles\/[^/]+$/,
        action: 'Deleted a knowledge base article',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/articles\/[^/]+\/versions\/[^/]+\/revert$/,
        action: 'Restored an earlier version of a knowledge base article',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/about\/remember$/,
        action: 'Changed a line in «About your panel»',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/about\/forget$/,
        action: 'Removed a line from «About your panel»',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/terms$/,
        action: 'Added a word to the assistant dictionary',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/assistant\/knowledge\/terms\/[^/]+$/,
        action: 'Changed a word in the assistant dictionary',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/assistant\/knowledge\/terms\/[^/]+$/,
        action: 'Deleted a word from the assistant dictionary',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/assistant\/knowledge\/import$/,
        action: 'Imported the nodeservice dictionary into the knowledge base',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/assistant\/conversations\/[^/]+$/,
        action: 'Deleted an assistant conversation',
    },
    { method: 'PUT', path: /^\/api\/wave\/limiter\/settings$/, action: 'Changed Limiter settings' },
    {
        method: 'POST',
        path: /^\/api\/wave\/limiter\/settings\/reset$/,
        action: 'Reset a Limiter setting',
    },
    {
        method: 'POST',
        path: /^\/api\/wave\/limiter\/users\/[^/]+\/actions$/,
        action: 'Limiter action with a subscription',
    },
    {
        method: 'PUT',
        path: /^\/api\/wave\/limiter\/credentials$/,
        action: 'Changed Limiter Telegram and MaxMind settings',
    },
    {
        method: 'DELETE',
        path: /^\/api\/wave\/limiter\/credentials$/,
        action: 'Removed Limiter Telegram and MaxMind settings',
    },
];

/** Шумные запросы, которые действиями не являются. */
const SKIP = [
    /^\/api\/wave\/settings\/language$/,
    /^\/api\/auth\/(status|refresh)/,
    // Превью иконки провайдера ничего не меняет.
    /^\/api\/wave\/billing\/providers\/icon-preview$/,
    // Проверка доступности адреса (рабочего или резервного) ничего не меняет.
    /^\/api\/wave\/nodes\/[^/]+\/reserve\/check(-primary)?$/,
    /^\/api\/wave\/nodes\/[^/]+\/checks$/,
    // Перечитать записи и баланс сервиса — ничего не меняет.
    /^\/api\/wave\/integrations\/dns\/refresh$/,
    // Цена до запуска и бесплатный поиск соседей ничего не меняют.
    /^\/api\/wave\/integrations\/dpi\/estimate$/,
    /^\/api\/wave\/integrations\/dpi\/tools\/noisy$/,
    /^\/api\/wave\/integrations\/[^/]+\/refresh$/,
    // Проверка сертификатов и сроков доменов ничего не меняет.
    /^\/api\/wave\/integrations\/domains\/check$/,
    // BS Checker: расчёт цены, подготовка изменения (сервису ничего не пишется), проверки — ничего не меняют.
    /^\/api\/wave\/integrations\/bschecker\/preview$/,
    /^\/api\/wave\/integrations\/bschecker\/(rentals|ws)\/[^/]+\/changes$/,
    /^\/api\/wave\/integrations\/bschecker\/ws\/[^/]+\/verify$/,
    /^\/api\/wave\/integrations\/bschecker\/rentals\/[^/]+\/check$/, // Ассистент: вопросы, остановка ответа, проверка ключа и списки моделей, начало входа ChatGPT, переименование
    // и смена модели беседы — ничего в панели не меняют (вопросы хранятся в самих беседах).
    /^\/api\/wave\/assistant\/chat$/,
    /^\/api\/wave\/assistant\/turns\/[^/]+\/stop$/,
    /^\/api\/wave\/assistant\/providers\/[^/]+\/(test|models)$/,
    /^\/api\/wave\/assistant\/chatgpt\/start$/,
    /^\/api\/wave\/assistant\/conversations\/[^/]+\/meta$/,
];

/**
 * Wave: журнал действий. Записывает каждый запрос, который что-то меняет (POST/PUT/PATCH/DELETE):
 * кто (администратор или токен API), что (описание из справочника), над чем, IP, получилось ли.
 * Тело запроса не сохраняется — пароли и токены в журнал не попадают.
 */
@Injectable()
export class WaveAuditInterceptor implements NestInterceptor {
    constructor(
        private readonly audit: WaveAuditService,
        private readonly reflector: Reflector,
    ) {}

    async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
        if (context.getType() !== 'http') return next.handle();

        const request = context
            .switchToHttp()
            .getRequest<{ clientIp?: string; user?: IJWTAuthPayload } & Request>();
        const method = request.method.toUpperCase();
        const path = (request.originalUrl ?? request.url).split('?')[0];
        if (
            !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
            SKIP.some((re) => re.test(path))
        ) {
            return next.handle();
        }

        const user = request.user;
        const isAuth = path.startsWith('/api/auth/');
        if (!user && !isAuth) return next.handle();

        const operation = this.reflector.get<{ summary?: string } | undefined>(
            API_OPERATION_KEY,
            context.getHandler(),
        );
        const action =
            WAVE_ACTIONS.find((item) => item.method === method && item.path.test(path))?.action ??
            operation?.summary ??
            `${method} ${path}`;

        const params = request.params as Record<string, string | undefined>;
        const body = (request.body ?? {}) as Record<string, unknown>;
        const uuid = params.uuid ?? params.userId ?? params.id;
        if (uuid && (await this.audit.isRepeat(path, uuid))) return next.handle();
        // Имя удаляемого объекта узнаём до удаления.
        const resolvedBefore = uuid ? await this.audit.resolveTarget(path, uuid) : null;

        let actorType: 'admin' | 'api' | 'guest' = 'guest';
        let actorName: null | string = null;
        if (user?.role === ROLE.ADMIN) {
            actorType = 'admin';
            actorName = user.username;
        } else if (user?.role === ROLE.API && user.uuid) {
            actorType = 'api';
            actorName = await this.audit.tokenName(user.uuid);
        } else if (isAuth && typeof body.username === 'string') {
            actorName = body.username.slice(0, 100);
        }

        const started = Date.now();
        const write = (status: number, response?: unknown) => {
            const result = (response as { response?: Record<string, unknown> } | undefined)
                ?.response;
            const fromResponse =
                result && typeof result === 'object'
                    ? ((result.username ??
                          result.name ??
                          result.remark ??
                          result.tag ??
                          result.title) as string | undefined)
                    : undefined;
            const changedKeys =
                path === '/api/wave/settings/env' && body.values && typeof body.values === 'object'
                    ? Object.keys(body.values).join(', ')
                    : null;
            const bulk = Array.isArray(body.uuids) ? `×${body.uuids.length}` : null;
            const target =
                resolvedBefore ??
                (typeof fromResponse === 'string' ? fromResponse : null) ??
                params.name ??
                changedKeys ??
                bulk ??
                uuid ??
                (typeof body.username === 'string' && !isAuth ? body.username : null);

            this.audit.record({
                actorType,
                actorName,
                actorUuid: user?.uuid ?? null,
                action,
                method,
                path: path.slice(0, 300),
                target: target ? String(target) : null,
                ip: request.clientIp ?? request.ip ?? null,
                status,
                durationMs: Date.now() - started,
            });
        };

        return next.handle().pipe(
            tap({
                next: (response) =>
                    write(
                        context.switchToHttp().getResponse<{ statusCode: number }>().statusCode,
                        response,
                    ),
                error: (error: unknown) =>
                    write(error instanceof HttpException ? error.getStatus() : 500),
            }),
        );
    }
}
