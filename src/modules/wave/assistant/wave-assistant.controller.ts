import type { Response } from 'express';

import { z } from 'zod';

import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    NotFoundException,
    Param,
    ParseUUIDPipe,
    Patch,
    Post,
    Put,
    Query,
    Res,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { tl } from '../wave-language';
import { CHATGPT_USAGE_URL, WaveAssistantChatgptService } from './wave-assistant-chatgpt.service';
import {
    TYPED_MODELS_MAX,
    WaveAssistantConnectionsService,
} from './wave-assistant-connections.service';
import { MEMORY_TEXT_MAX, WaveAssistantMemoryService } from './wave-assistant-memory.service';
import {
    ASSISTANT_PROVIDERS,
    isAssistantProvider,
    PROVIDER_INFO,
    TAssistantProvider,
} from './wave-assistant.providers';
import { QUESTION_MAX, WaveAssistantService } from './wave-assistant.service';
import { TAssistantTurnEvent } from './wave-assistant.types';

const provider = z.enum(ASSISTANT_PROVIDERS);
const modelRef = z.object({ provider, model: z.string().trim().min(1).max(200) });

const chatSchema = z.object({
    conversationUuid: z.string().uuid().optional(),
    text: z
        .string()
        .min(1)
        .max(QUESTION_MAX + 1000),
    model: modelRef.optional(),
    context: z.object({ kind: z.enum(['node', 'event']), id: z.string().uuid() }).optional(),
});
const connectSchema = z.object({
    key: z.string().max(600).optional(),
    models: z.array(z.string().max(200)).max(TYPED_MODELS_MAX).optional(),
});
const testSchema = z.object({
    key: z.string().max(600).optional(),
    model: z.string().trim().min(1).max(200),
});
const modelsSchema = z.object({ key: z.string().max(600).optional() });
const finishSchema = z.object({ loginId: z.string().uuid(), url: z.string().min(4).max(8000) });
const metaSchema = z.object({ title: z.string().max(200).optional(), model: modelRef.optional() });
const memorySchema = z.object({
    text: z
        .string()
        .min(1)
        .max(MEMORY_TEXT_MAX + 100),
});

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
    const result = schema.safeParse(body ?? {});
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new BadRequestException(
            issue
                ? `${issue.path.join('.') || 'body'}: ${issue.message}`
                : tl('Invalid request', 'Неверный запрос'),
        );
    }
    return result.data;
}

function providerOf(name: string): TAssistantProvider {
    if (!isAssistantProvider(name))
        throw new NotFoundException(tl('Unknown provider.', 'Такого провайдера нет.'));
    return name;
}

/** Wave: ассистент — беседы, подключения провайдеров, память. Только для администратора панели. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/assistant')
export class WaveAssistantController {
    constructor(
        private readonly assistant: WaveAssistantService,
        private readonly connections: WaveAssistantConnectionsService,
        private readonly chatgpt: WaveAssistantChatgptService,
        private readonly memory: WaveAssistantMemoryService,
    ) {}

    // ── Подключения ──

    @Get('status')
    @HttpCode(HttpStatus.OK)
    async status() {
        return { response: { ...(await this.connections.status()), usageUrl: CHATGPT_USAGE_URL } };
    }

    /** Модели всех подключённых провайдеров — для выбора в чате и модели по умолчанию. */
    @Get('models')
    @HttpCode(HttpStatus.OK)
    async models() {
        return { response: { items: await this.connections.modelOptions() } };
    }

    @Put('default-model')
    @HttpCode(HttpStatus.OK)
    async setDefault(@Body() body: unknown) {
        const ref = parse(modelRef, body);
        await this.connections.setDefault(ref);
        return { response: { name: `${PROVIDER_INFO[ref.provider].name} · ${ref.model}` } };
    }

    /** Список моделей провайдера по ключу из окна (до сохранения) или сохранённому. */
    @Post('providers/:name/models')
    @HttpCode(HttpStatus.OK)
    async providerModels(@Param('name') name: string, @Body() body: unknown) {
        const key = providerOf(name);
        const { key: secret } = parse(modelsSchema, body);
        if (key === 'openai' && !secret?.trim()) {
            const status = await this.connections.status();
            if (status.providers.find((item) => item.key === 'openai')?.method === 'subscription')
                return {
                    response: {
                        items: this.chatgpt
                            .models()
                            .map((model) => ({ id: model.id, name: model.name, price: null })),
                    },
                };
        }
        if (!secret?.trim()) {
            const items = await this.connections.providerModels(key);
            return {
                response: {
                    items: items.map((item) => ({
                        id: item.model,
                        name: item.label,
                        price: item.price,
                    })),
                },
            };
        }
        try {
            const items = await this.connections.listedModels(key, secret.trim());
            return {
                response: {
                    items: items.map((item) => ({
                        id: item.id,
                        name: item.name,
                        price: item.price
                            ? `${Math.round(item.price.input * 1e6 * 100) / 100} $ / ${Math.round(item.price.output * 1e6 * 100) / 100} $`
                            : null,
                    })),
                },
            };
        } catch (error) {
            const { llmErrorText } = await import('./wave-assistant.errors');
            throw new BadRequestException(llmErrorText(error, PROVIDER_INFO[key].name));
        }
    }

    @Post('providers/:name/test')
    @HttpCode(HttpStatus.OK)
    async test(@Param('name') name: string, @Body() body: unknown) {
        return { response: await this.connections.test(providerOf(name), parse(testSchema, body)) };
    }

    @Get('providers/:name/balance')
    @HttpCode(HttpStatus.OK)
    async balance(@Param('name') name: string) {
        return {
            response: {
                balance: await this.connections.balance(providerOf(name)).catch(() => null),
            },
        };
    }

    @Post('providers/:name')
    @HttpCode(HttpStatus.OK)
    async connect(@Param('name') name: string, @Body() body: unknown) {
        const key = providerOf(name);
        const status = await this.connections.connectKey(key, parse(connectSchema, body));
        return { response: { ...status, name: PROVIDER_INFO[key].name } };
    }

    @Delete('providers/:name')
    @HttpCode(HttpStatus.OK)
    async disconnect(@Param('name') name: string) {
        const key = providerOf(name);
        const status = await this.connections.disconnect(key);
        return { response: { ...status, name: PROVIDER_INFO[key].name } };
    }

    /** Вход подпиской ChatGPT: ссылка на страницу OpenAI. Повторный вход — с выданным раньше id приложения. */
    @Post('chatgpt/start')
    @HttpCode(HttpStatus.OK)
    async chatgptStart() {
        const clientId = await this.connections.subscriptionClientId();
        return { response: await this.chatgpt.start(clientId) };
    }

    @Post('chatgpt/finish')
    @HttpCode(HttpStatus.OK)
    async chatgptFinish(@Body() body: unknown) {
        const { loginId, url } = parse(finishSchema, body);
        const { tokens, account } = await this.chatgpt.finish(loginId, url);
        await this.connections.connectSubscription(tokens, account);
        return {
            response: { ...(await this.connections.status()), name: account.email ?? 'ChatGPT' },
        };
    }

    // ── Беседы ──

    @Get('conversations')
    @HttpCode(HttpStatus.OK)
    async conversations(@Query('q') query?: string) {
        return { response: { items: await this.assistant.conversations(query?.slice(0, 200)) } };
    }

    @Get('conversations/:uuid')
    @HttpCode(HttpStatus.OK)
    async conversation(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.assistant.conversation(uuid) };
    }

    /** Переименовать беседу или сменить её модель — в журнал не пишется. */
    @Patch('conversations/:uuid/meta')
    @HttpCode(HttpStatus.OK)
    async meta(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const input = parse(metaSchema, body);
        let view =
            input.title !== undefined ? await this.assistant.rename(uuid, input.title) : null;
        if (input.model) view = await this.assistant.setModel(uuid, input.model);
        if (!view) throw new BadRequestException(tl('Nothing to change.', 'Нечего менять.'));
        return { response: view };
    }

    @Delete('conversations/:uuid')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const { conversation } = await this.assistant.conversation(uuid);
        await this.assistant.remove(uuid);
        return { response: { removed: true, title: conversation.title } };
    }

    /** Вопрос: ответ идёт потоком событий (text/event-stream). Ушли со страницы — ответ допишется на сервере. */
    @Post('chat')
    async chat(@Body() body: unknown, @Res() res: Response) {
        const turnId = await this.assistant.start(parse(chatSchema, body));
        this.stream(res, turnId);
    }

    /** Дочитать идущий (или только что законченный) ответ. */
    @Get('turns/:id')
    async turn(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
        this.stream(res, id);
    }

    @Post('turns/:id/stop')
    @HttpCode(HttpStatus.OK)
    async stop(@Param('id', ParseUUIDPipe) id: string) {
        return { response: { stopped: this.assistant.stop(id) } };
    }

    private stream(res: Response, turnId: string) {
        res.status(200);
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('x-accel-buffering', 'no');
        res.flushHeaders();
        const write = (text: string) => {
            if (!res.writableEnded) res.write(text);
        };
        const send = (event: TAssistantTurnEvent | { type: 'gone' }) => {
            write(`data: ${JSON.stringify(event)}\n\n`);
            if (event.type === 'done' || event.type === 'error' || event.type === 'gone') res.end();
        };
        const unsubscribe = this.assistant.subscribe(turnId, send);
        if (!unsubscribe) {
            send({ type: 'gone' });
            return;
        }
        // Пустые строки раз в 15 с — чтобы прокси не закрыл соединение, пока модель думает.
        const ping = setInterval(() => write(': ping\n\n'), 15_000);
        res.on('close', () => {
            clearInterval(ping);
            unsubscribe();
        });
    }

    // ── Память ──

    @Get('memory')
    @HttpCode(HttpStatus.OK)
    async memoryList() {
        return { response: { items: await this.memory.list() } };
    }

    @Post('memory')
    @HttpCode(HttpStatus.OK)
    async memoryAdd(@Body() body: unknown) {
        const item = await this.memory.add({
            text: parse(memorySchema, body).text,
            author: 'owner',
        });
        return { response: { ...item, title: item.text } };
    }

    @Patch('memory/:uuid')
    @HttpCode(HttpStatus.OK)
    async memoryUpdate(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const item = await this.memory.update(uuid, parse(memorySchema, body).text, 'owner');
        return { response: { ...item, title: item.text } };
    }

    @Delete('memory/:uuid')
    @HttpCode(HttpStatus.OK)
    async memoryRemove(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const item = await this.memory.find(uuid);
        await this.memory.remove(uuid);
        return { response: { removed: true, title: item.text } };
    }
}
