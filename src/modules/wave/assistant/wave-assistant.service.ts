import { WaveAssistantConversation, WaveAssistantMessage } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { tl, waveLanguage } from '../wave-language';
import { WaveKbService } from './knowledge/wave-kb.service';
import { emptyUsage, ILlmMessage, ILlmUsage, LlmError, TLlmBlock } from './llm/llm.types';
import { costFromPrice } from './wave-assistant-catalog.service';
import {
    IResolvedModel,
    WaveAssistantConnectionsService,
} from './wave-assistant-connections.service';
import { WaveAssistantToolsService } from './wave-assistant-tools.service';
import { llmErrorText } from './wave-assistant.errors';
import { buildSystemPrompt } from './wave-assistant.prompt';
import { IAssistantModelRef, PROVIDER_INFO } from './wave-assistant.providers';
import {
    IAssistantAdvice,
    IAssistantContext,
    IAssistantConversationView,
    IAssistantMessageExtra,
    IAssistantMessageView,
    IAssistantKnowledgeWrite,
    IAssistantRemembered,
    IAssistantTrailItem,
    TAssistantTurnEvent,
} from './wave-assistant.types';
import { urlsInText, WEB_FOUND_KEEP, WaveWebScope, WaveWebService } from './web/wave-web.service';

/** Сколько шагов «посмотреть → подумать» в одном ответе. */
const MAX_ROUNDS = 10;
const MAX_OUTPUT_TOKENS = 16_000;
/** Сколько прошлых сообщений беседы помнит модель (по объёму текста). */
const HISTORY_CHARS = 60_000;
const HISTORY_MESSAGES = 40;
export const QUESTION_MAX = 100_000;
/** Готовые ответы держим в памяти 10 минут — вернувшийся на страницу дочитает их потоком. */
const TURN_KEEP_MS = 10 * 60 * 1000;
const TITLE_MAX = 80;

const PROMISE_RE =
    /(?:сейчас|сразу|теперь|далее|давайте)\s+(?:посмотрю|проверю|запрошу|получу|узнаю|уточню|прочитаю)|(?:вызову|вызываю)\s+(?:инструмент|функцию)|let me (?:check|look)/i;

interface ITurn {
    id: string;
    conversationUuid: string;
    events: TAssistantTurnEvent[];
    listeners: Set<(event: TAssistantTurnEvent) => void>;
    controller: AbortController;
    done: boolean;
    finishedAt: number;
}

export interface IChatInput {
    conversationUuid?: string;
    text: string;
    model?: IAssistantModelRef;
    context?: { kind: 'event' | 'node'; id: string };
}

const messageView = (row: WaveAssistantMessage): IAssistantMessageView => ({
    uuid: row.uuid,
    role: row.role === 'user' ? 'user' : 'assistant',
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    extra: (row.extra ?? {}) as IAssistantMessageExtra,
});

const textOf = (blocks: TLlmBlock[]) =>
    blocks
        .filter((block): block is Extract<TLlmBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();

const titleOf = (text: string) => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
};

const addUsage = (sum: ILlmUsage, add: ILlmUsage) => {
    sum.input += add.input;
    sum.output += add.output;
    sum.cacheRead += add.cacheRead;
    sum.cacheWrite += add.cacheWrite;
};

/**
 * Беседы с ассистентом. Ход ответа идёт на сервере сам по себе: браузер подписывается на его события и может
 * уйти — ответ допишется и сохранится, а вернувшись, его можно дочитать. Одна беседа — один ход за раз.
 */
@Injectable()
export class WaveAssistantService {
    private readonly logger = new Logger(WaveAssistantService.name);
    private turns = new Map<string, ITurn>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly connections: WaveAssistantConnectionsService,
        private readonly kb: WaveKbService,
        private readonly tools: WaveAssistantToolsService,
        private readonly monitorSettings: WaveMonitorSettingsService,
        private readonly web: WaveWebService,
    ) {}

    // ── Беседы ──

    private runningOf(conversationUuid: string): null | string {
        for (const turn of this.turns.values())
            if (turn.conversationUuid === conversationUuid && !turn.done) return turn.id;
        return null;
    }

    private conversationView(row: WaveAssistantConversation): IAssistantConversationView {
        return {
            uuid: row.uuid,
            title: row.title,
            model: (row.model ?? null) as IAssistantModelRef | null,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            running: this.runningOf(row.uuid),
        };
    }

    public async conversations(query?: string): Promise<IAssistantConversationView[]> {
        const search = query?.trim();
        const rows = await this.prisma.waveAssistantConversation.findMany({
            where: search
                ? {
                      OR: [
                          { title: { contains: search, mode: 'insensitive' } },
                          {
                              messages: {
                                  some: { content: { contains: search, mode: 'insensitive' } },
                              },
                          },
                      ],
                  }
                : undefined,
            orderBy: { updatedAt: 'desc' },
            take: 200,
        });
        return rows.map((row) => this.conversationView(row));
    }

    public async conversation(
        uuid: string,
    ): Promise<{ conversation: IAssistantConversationView; messages: IAssistantMessageView[] }> {
        const row = await this.prisma.waveAssistantConversation.findUnique({ where: { uuid } });
        if (!row) throw new NotFoundException(tl('Conversation not found.', 'Беседа не найдена.'));
        const messages = await this.prisma.waveAssistantMessage.findMany({
            where: { conversationUuid: uuid },
            orderBy: { createdAt: 'asc' },
        });
        return { conversation: this.conversationView(row), messages: messages.map(messageView) };
    }

    public async rename(uuid: string, title: string): Promise<IAssistantConversationView> {
        const clean = titleOf(title);
        if (!clean) throw new BadRequestException(tl('Enter a title.', 'Введите название.'));
        const row = await this.prisma.waveAssistantConversation
            .update({ where: { uuid }, data: { title: clean } })
            .catch(() => null);
        if (!row) throw new NotFoundException(tl('Conversation not found.', 'Беседа не найдена.'));
        return this.conversationView(row);
    }

    public async setModel(
        uuid: string,
        model: IAssistantModelRef,
    ): Promise<IAssistantConversationView> {
        const row = await this.prisma.waveAssistantConversation
            .update({
                where: { uuid },
                data: { model: { provider: model.provider, model: model.model } },
            })
            .catch(() => null);
        if (!row) throw new NotFoundException(tl('Conversation not found.', 'Беседа не найдена.'));
        return this.conversationView(row);
    }

    public async remove(uuid: string): Promise<void> {
        const running = this.runningOf(uuid);
        if (running) this.turns.get(running)?.controller.abort();
        await this.prisma.waveAssistantConversation.delete({ where: { uuid } }).catch(() => {
            throw new NotFoundException(tl('Conversation not found.', 'Беседа не найдена.'));
        });
    }

    // ── Ход ответа ──

    /** Начать ответ: сохраняем вопрос, ход идёт в фоне; события — через subscribe. */
    public async start(input: IChatInput): Promise<string> {
        this.forgetOld();
        const text = input.text.trim();
        if (!text) throw new BadRequestException(tl('Ask something.', 'Напишите вопрос.'));
        if (text.length > QUESTION_MAX)
            throw new BadRequestException(
                tl(
                    `The text is too long: ${text.length} of ${QUESTION_MAX} characters. Split it into parts.`,
                    `Слишком длинный текст: ${text.length} из ${QUESTION_MAX} знаков. Разбейте его на части.`,
                ),
            );

        let conversation = input.conversationUuid
            ? await this.prisma.waveAssistantConversation.findUnique({
                  where: { uuid: input.conversationUuid },
              })
            : null;
        if (input.conversationUuid && !conversation)
            throw new NotFoundException(tl('Conversation not found.', 'Беседа не найдена.'));
        if (conversation && this.runningOf(conversation.uuid))
            throw new ConflictException(
                tl(
                    'The assistant is still answering in this conversation.',
                    'Ассистент ещё отвечает в этой беседе.',
                ),
            );

        const model =
            input.model ??
            ((conversation?.model ?? null) as IAssistantModelRef | null) ??
            (await this.connections.defaultModel());
        if (!model)
            throw new BadRequestException(
                tl(
                    'Connect a provider in the assistant settings first.',
                    'Сначала подключите провайдера в настройках ассистента.',
                ),
            );
        // Модель проверяем до записи вопроса: неподключённый провайдер — сразу понятная ошибка.
        const resolved = await this.connections.resolve(model);

        const context = input.context
            ? await this.tools.context(input.context.kind, input.context.id)
            : null;
        if (!conversation)
            conversation = await this.prisma.waveAssistantConversation.create({
                data: {
                    title: titleOf(text),
                    model: { provider: model.provider, model: model.model },
                },
            });
        else if (input.model)
            conversation = await this.prisma.waveAssistantConversation.update({
                where: { uuid: conversation.uuid },
                data: { model: { provider: model.provider, model: model.model } },
            });

        const contextView: IAssistantContext | null = context
            ? { kind: input.context!.kind, id: input.context!.id, label: context.label }
            : null;
        const user = await this.prisma.waveAssistantMessage.create({
            data: {
                conversationUuid: conversation.uuid,
                role: 'user',
                content: text,
                extra: { context: contextView } as object,
            },
        });

        const turn: ITurn = {
            id: randomUUID(),
            conversationUuid: conversation.uuid,
            events: [],
            listeners: new Set(),
            controller: new AbortController(),
            done: false,
            finishedAt: 0,
        };
        this.turns.set(turn.id, turn);
        this.emit(turn, {
            type: 'start',
            turnId: turn.id,
            conversation: this.conversationView(conversation),
            user: messageView(user),
            model: {
                provider: resolved.provider,
                model: resolved.model,
                label: resolved.label,
                via: resolved.via,
            },
        });
        void this.run(turn, conversation, user, resolved, context?.brief ?? null).catch(
            (error: unknown) => {
                this.logger.error(`assistant turn crashed: ${String(error)}`);
            },
        );
        return turn.id;
    }

    /** Подписаться на события хода: сначала всё, что уже было, потом новые. null — хода нет (устарел). */
    public subscribe(
        turnId: string,
        listener: (event: TAssistantTurnEvent) => void,
    ): (() => void) | null {
        const turn = this.turns.get(turnId);
        if (!turn) return null;
        for (const event of turn.events) listener(event);
        if (turn.done) return () => undefined;
        turn.listeners.add(listener);
        return () => turn.listeners.delete(listener);
    }

    public stop(turnId: string): boolean {
        const turn = this.turns.get(turnId);
        if (!turn || turn.done) return false;
        turn.controller.abort();
        return true;
    }

    private emit(turn: ITurn, event: TAssistantTurnEvent) {
        // Куски текста не копим по одному — склеиваем подряд идущие, чтобы повтор для вернувшегося был коротким.
        const last = turn.events.at(-1);
        if (event.type === 'text' && last?.type === 'text') last.delta += event.delta;
        else turn.events.push(event.type === 'text' ? { ...event } : event);
        for (const listener of turn.listeners) {
            try {
                listener(event);
            } catch {
                // слушатель отвалился — не мешает остальным
            }
        }
        if (event.type === 'done' || event.type === 'error') {
            turn.done = true;
            turn.finishedAt = Date.now();
            turn.listeners.clear();
        }
    }

    private forgetOld() {
        const now = Date.now();
        for (const [id, turn] of this.turns)
            if (turn.done && now - turn.finishedAt > TURN_KEEP_MS) this.turns.delete(id);
    }

    /** История беседы для модели: только текст, без неудавшихся вопросов, с конца — сколько влезает. */
    private async history(conversationUuid: string, excludeUuid: string): Promise<ILlmMessage[]> {
        const rows = await this.prisma.waveAssistantMessage.findMany({
            where: { conversationUuid, uuid: { not: excludeUuid } },
            orderBy: { createdAt: 'desc' },
            take: HISTORY_MESSAGES * 2,
        });
        const ordered = rows.reverse();
        const items: ILlmMessage[] = [];
        for (let index = 0; index < ordered.length; index += 1) {
            const row = ordered[index];
            const extra = (row.extra ?? {}) as IAssistantMessageExtra;
            const next = ordered[index + 1];
            const failedNext = next && ((next.extra ?? {}) as IAssistantMessageExtra).error;
            if (row.role === 'assistant' && (extra.error || !row.content.trim())) continue;
            if (row.role === 'user' && failedNext) continue;
            const prefix =
                row.role === 'user' && extra.context
                    ? `(Вопрос задан: ${extra.context.label})\n`
                    : '';
            items.push({
                role: row.role === 'user' ? 'user' : 'assistant',
                content: [{ type: 'text', text: `${prefix}${row.content}` }],
            });
        }
        // С конца — сколько помещается по объёму; первым должен идти вопрос владельца.
        let chars = 0;
        let from = items.length;
        while (from > 0 && items.length - from < HISTORY_MESSAGES) {
            const size = textOf(items[from - 1].content).length;
            if (chars + size > HISTORY_CHARS) break;
            chars += size;
            from -= 1;
        }
        const kept = items.slice(from);
        while (kept[0]?.role === 'assistant') kept.shift();
        if (from > 0 && kept.length)
            kept[0].content.unshift({
                type: 'text',
                text: `(Начало беседы — ${from} сообщ. — сюда не вошло, чтобы запрос не разрастался.)`,
            });
        return kept;
    }

    private async run(
        turn: ITurn,
        conversation: WaveAssistantConversation,
        user: WaveAssistantMessage,
        resolved: IResolvedModel,
        brief: null | string,
    ): Promise<void> {
        const started = Date.now();
        const signal = turn.controller.signal;
        const usage = emptyUsage();
        let cost = null as null | { amount: number; currency: 'RUB' | 'USD'; estimate: boolean };
        let costKnown = true;
        const looked: string[] = [];
        const interim: string[] = [];
        const trail: IAssistantTrailItem[] = [];
        const requestIds: string[] = [];
        const advice: IAssistantAdvice[] = [];
        const remembered: IAssistantRemembered[] = [];
        const knowledge: IAssistantKnowledgeWrite[] = [];
        /** Что можно открыть в интернете; null — право «Открывать сайты» выключено. */
        let webScope: null | WaveWebScope = null;
        let roundText = '';
        let answer = '';
        const modelView = {
            provider: resolved.provider,
            model: resolved.model,
            label: resolved.label,
            via: resolved.via,
        };

        const finish = async (error: null | string, stopped = false) => {
            // Сумма посчитана по цене модели, а шлюз умеет точную (zveno) — уточним после ответа.
            const settle =
                resolved.exactCost && requestIds.length && (!costKnown || cost?.estimate)
                    ? resolved.exactCost
                    : null;
            const extra: IAssistantMessageExtra = {
                trail,
                interim,
                looked,
                advice,
                remembered,
                knowledge,
                ...(webScope?.found.size
                    ? { web: { links: [...webScope.found].slice(0, WEB_FOUND_KEEP) } }
                    : {}),
                model: modelView,
                usage,
                cost: costKnown ? cost : null,
                seconds: Math.round((Date.now() - started) / 1000),
                ...(settle ? { costPending: true } : {}),
                ...(error ? { error } : {}),
                ...(stopped ? { stopped: true } : {}),
            };
            const content = stopped ? (answer || roundText).trim() : answer.trim();
            const saved = await this.prisma.waveAssistantMessage.create({
                data: {
                    conversationUuid: conversation.uuid,
                    role: 'assistant',
                    content,
                    extra: extra as object,
                },
            });
            await this.prisma.waveAssistantConversation
                .update({ where: { uuid: conversation.uuid }, data: { updatedAt: new Date() } })
                .catch(() => undefined);
            if (settle) void this.settleCost(saved.uuid, settle, [...requestIds]);
            const message = messageView(saved);
            if (error && !stopped)
                this.emit(turn, { type: 'error', message: error, saved: message });
            else this.emit(turn, { type: 'done', message });
        };

        try {
            const [about, monitor, hints, webOn] = await Promise.all([
                this.kb.aboutForPrompt().catch(() => null),
                this.monitorSettings.get().catch(() => null),
                this.kb.hintsFor(user.content).catch(() => null),
                this.web.enabled().catch(() => false),
            ]);
            if (webOn)
                webScope = await this.web
                    .scopeFor(conversation.uuid, user.content)
                    .catch(() => new WaveWebScope(urlsInText(user.content)));
            const system = buildSystemPrompt({
                language: waveLanguage(),
                now: new Date(),
                timeZone: monitor?.timeZone && monitor.timeZone !== 'UTC' ? monitor.timeZone : null,
                panelUrl: process.env.FRONT_END_DOMAIN
                    ? `https://${process.env.FRONT_END_DOMAIN}`
                    : null,
                about,
                web: webOn,
            });
            const messages = await this.history(conversation.uuid, user.uuid);
            messages.push({
                role: 'user',
                content: [
                    ...(brief ? [{ type: 'text' as const, text: brief }] : []),
                    ...(hints ? [{ type: 'text' as const, text: hints }] : []),
                    { type: 'text', text: user.content },
                ],
            });
            const tools = this.tools.definitions({ web: webOn });
            const toolContext = {
                conversationUuid: conversation.uuid,
                conversationTitle: conversation.title,
                web: webScope,
            };

            let nudges = 0;
            for (let round = 0; round <= MAX_ROUNDS; round += 1) {
                const last = round === MAX_ROUNDS;
                if (last)
                    messages.push({
                        role: 'user',
                        content: [
                            {
                                type: 'text',
                                text: 'Дайте итоговый ответ владельцу по уже полученным данным. Инструменты больше недоступны.',
                            },
                        ],
                    });
                roundText = '';
                const result = await this.roundWithRetry(resolved, {
                    model: resolved.model,
                    system,
                    messages,
                    tools: last ? [] : tools,
                    maxOutputTokens: MAX_OUTPUT_TOKENS,
                    signal,
                    onText: (delta) => {
                        roundText += delta;
                        this.emit(turn, { type: 'text', delta });
                    },
                });
                addUsage(usage, result.usage);
                if (result.requestId) requestIds.push(result.requestId);
                const stepCost =
                    result.cost ?? (resolved.estimate ? resolved.estimate(result.usage) : null);
                if (stepCost) {
                    cost = {
                        amount: (cost?.amount ?? 0) + stepCost.amount,
                        currency: stepCost.currency,
                        estimate: (cost?.estimate ?? false) || !result.cost,
                    };
                } else if (result.usage.input || result.usage.output) costKnown = false;

                const uses = result.blocks.filter(
                    (block): block is Extract<TLlmBlock, { type: 'tool_use' }> =>
                        block.type === 'tool_use',
                );
                const text = textOf(result.blocks);
                if (!uses.length) {
                    // Пусто или «сейчас посмотрю» без вызова — подталкиваем (не больше двух раз за ответ).
                    if (!last && nudges < 2 && (!text || PROMISE_RE.test(text))) {
                        nudges += 1;
                        if (text) {
                            interim.push(text);
                            trail.push({ kind: 'say', text });
                            this.emit(turn, { type: 'interim' });
                            messages.push({
                                role: 'assistant',
                                content: result.blocks,
                                native: result.native,
                            });
                        }
                        messages.push({
                            role: 'user',
                            content: [
                                {
                                    type: 'text',
                                    text: text
                                        ? 'Вы обещали посмотреть данные, но не вызвали инструмент. Вызовите нужный инструмент сейчас и ответьте по его результату.'
                                        : 'Ответ пустой. Вызовите нужный инструмент или ответьте по уже имеющимся данным.',
                                },
                            ],
                        });
                        continue;
                    }
                    answer = text;
                    break;
                }

                if (text) {
                    interim.push(text);
                    trail.push({ kind: 'say', text });
                    this.emit(turn, { type: 'interim' });
                }
                messages.push({ role: 'assistant', content: result.blocks, native: result.native });
                const results: TLlmBlock[] = [];
                for (const use of uses) {
                    // Совет и память — не чтение панели: в «Посмотрел» их не пишем.
                    const reading = !NOT_READING.has(use.name);
                    if (reading)
                        this.emit(turn, {
                            type: 'step',
                            label: this.tools.label(use.name, use.input),
                        });
                    const outcome = await this.tools.run(use.name, use.input, {
                        ...toolContext,
                        ownerText: user.content,
                    });
                    if (reading && !looked.includes(outcome.label)) looked.push(outcome.label);
                    if (reading && trail.at(-1)?.text !== outcome.label)
                        trail.push({
                            kind: 'look',
                            text: outcome.label,
                            ...(outcome.url ? { url: outcome.url } : {}),
                        });
                    if (
                        outcome.advice &&
                        advice.length < 2 &&
                        !advice.some((item) => sameAdvice(item, outcome.advice!))
                    ) {
                        advice.push(outcome.advice);
                        this.emit(turn, { type: 'advice', advice: outcome.advice });
                    }
                    if (outcome.remembered) {
                        remembered.push(outcome.remembered);
                        this.emit(turn, { type: 'remembered', remembered: outcome.remembered });
                    }
                    if (outcome.knowledge) {
                        knowledge.push(outcome.knowledge);
                        this.emit(turn, { type: 'knowledge', knowledge: outcome.knowledge });
                    }
                    results.push({
                        type: 'tool_result',
                        toolUseId: use.id,
                        content: outcome.content,
                        ...(outcome.error ? { isError: true } : {}),
                    });
                }
                messages.push({ role: 'user', content: results });
            }

            if (!answer.trim())
                answer = tl(
                    'The model did not give an answer. Ask again or pick another model.',
                    'Модель не дала ответа. Повторите вопрос или выберите другую модель.',
                );
            await finish(null);
        } catch (error) {
            const stopped = signal.aborted;
            if (!stopped)
                this.logger.warn(
                    `assistant ${resolved.provider}/${resolved.model}: ${error instanceof Error ? error.message : String(error)}`,
                );
            const text = stopped
                ? tl('Stopped.', 'Остановлено.')
                : llmErrorText(error, providerName(resolved), resolved.model);
            await finish(text, stopped).catch((saveError: unknown) => {
                this.logger.error(`assistant save failed: ${String(saveError)}`);
                this.emit(turn, { type: 'error', message: text, saved: null });
            });
        }
    }

    /**
     * Точная стоимость после ответа (zveno считает её не сразу): несколько попыток, потом запись в ответ. Не
     * вышло — остаётся примерная, отметка «уточняется» снимается.
     */
    private async settleCost(
        messageUuid: string,
        exactCost: NonNullable<IResolvedModel['exactCost']>,
        requestIds: string[],
    ): Promise<void> {
        let exact: Awaited<ReturnType<typeof exactCost>> = null;
        for (const wait of SETTLE_WAITS_MS) {
            await new Promise((resolve) => setTimeout(resolve, wait));
            exact = await exactCost(requestIds).catch(() => null);
            if (exact) break;
        }
        try {
            const row = await this.prisma.waveAssistantMessage.findUnique({
                where: { uuid: messageUuid },
            });
            if (!row) return;
            const { costPending: _pending, ...extra } = (row.extra ?? {}) as IAssistantMessageExtra;
            await this.prisma.waveAssistantMessage.update({
                where: { uuid: messageUuid },
                data: {
                    extra: (exact
                        ? { ...extra, cost: { ...exact, estimate: false } }
                        : extra) as object,
                },
            });
        } catch (error) {
            this.logger.debug(`assistant cost: ${String(error)}`);
        }
    }

    /** Один шаг модели; частота, перегрузка и сбой — один повтор, если текст ещё не пошёл. */
    private async roundWithRetry(
        resolved: IResolvedModel,
        request: Parameters<IResolvedModel['client']['round']>[0],
    ) {
        let emitted = false;
        const onText = (delta: string) => {
            emitted = true;
            request.onText(delta);
        };
        try {
            return await resolved.client.round({ ...request, onText });
        } catch (error) {
            const retryable =
                error instanceof LlmError &&
                ['network', 'overloaded', 'rate', 'server', 'timeout'].includes(error.kind) &&
                (error.retryAfterMs ?? 0) <= 30_000;
            if (!retryable || emitted || request.signal.aborted) throw error;
            const wait = (error as LlmError).retryAfterMs ?? 2000;
            await new Promise((resolve) => setTimeout(resolve, Math.max(1000, wait)));
            if (request.signal.aborted) throw new LlmError('aborted', null, 'stopped');
            return resolved.client.round({ ...request, onText });
        }
    }
}

const NOT_READING = new Set(['recommend_check', 'remember', 'add_terms', 'save_article']);

/** Когда спрашивать точную стоимость после ответа (всего ~45 с; панель перечитывает беседу в те же сроки). */
const SETTLE_WAITS_MS = [1500, 3500, 10_000, 30_000];

const sameAdvice = (a: IAssistantAdvice, b: IAssistantAdvice) =>
    a.check === b.check && a.nodeUuid === b.nodeUuid;

const providerName = (resolved: IResolvedModel) =>
    resolved.provider === 'openai' && /ChatGPT/i.test(resolved.via)
        ? 'ChatGPT'
        : PROVIDER_INFO[resolved.provider].name;

/** Для проверки цены вне хода (тесты). */
export { costFromPrice };
