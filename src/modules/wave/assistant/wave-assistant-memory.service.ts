import { WaveAssistantMemory } from '@prisma/client';

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { tl } from '../wave-language';

/** Сколько записей памяти и какой длины: вся память идёт в каждый вопрос. */
export const MEMORY_LIMIT = 200;
export const MEMORY_TEXT_MAX = 500;

export interface IAssistantMemoryView {
    uuid: string;
    text: string;
    author: 'assistant' | 'owner';
    conversationUuid: null | string;
    conversationTitle: null | string;
    createdAt: string;
    updatedAt: string;
}

const view = (row: WaveAssistantMemory): IAssistantMemoryView => ({
    uuid: row.uuid,
    text: row.text,
    author: row.author === 'owner' ? 'owner' : 'assistant',
    conversationUuid: row.conversationUuid,
    conversationTitle: row.conversationTitle,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
});

/** Одна строка, без лишних пробелов, не длиннее предела. */
export function cleanMemoryText(text: string): string {
    return text.replace(/\s+/g, ' ').trim().slice(0, MEMORY_TEXT_MAX);
}

/**
 * Память ассистента: пояснения терминов и заметки о панели. Пишет ассистент сам (со слов владельца) и владелец;
 * владелец видит всё в настройках и правит. В подсказку модели идёт целиком — с короткими номерами, чтобы
 * ассистент мог поправить запись, а не плодить повтор.
 */
@Injectable()
export class WaveAssistantMemoryService {
    constructor(private readonly prisma: PrismaService) {}

    public async list(): Promise<IAssistantMemoryView[]> {
        const rows = await this.prisma.waveAssistantMemory.findMany({
            orderBy: { createdAt: 'asc' },
            take: MEMORY_LIMIT,
        });
        return rows.map(view);
    }

    /** Для подсказки модели: короткий номер (первые 8 знаков) — текст. */
    public async forPrompt(): Promise<{ id: string; text: string }[]> {
        const rows = await this.prisma.waveAssistantMemory.findMany({
            orderBy: { createdAt: 'asc' },
            take: MEMORY_LIMIT,
            select: { uuid: true, text: true },
        });
        return rows.map((row) => ({ id: row.uuid.slice(0, 8), text: row.text }));
    }

    public async add(input: {
        author: 'assistant' | 'owner';
        conversationTitle?: null | string;
        conversationUuid?: null | string;
        text: string;
    }): Promise<IAssistantMemoryView> {
        const text = cleanMemoryText(input.text);
        if (!text) throw new BadRequestException(tl('The note is empty.', 'Заметка пустая.'));
        const count = await this.prisma.waveAssistantMemory.count();
        if (count >= MEMORY_LIMIT)
            throw new BadRequestException(
                tl(
                    `Memory is full (${MEMORY_LIMIT} notes). Delete old notes first.`,
                    `Память заполнена (${MEMORY_LIMIT} заметок). Сначала удалите старые.`,
                ),
            );
        // Та же заметка уже есть — не плодим повтор.
        const same = await this.prisma.waveAssistantMemory.findFirst({ where: { text } });
        if (same) return view(same);
        const row = await this.prisma.waveAssistantMemory.create({
            data: {
                text,
                author: input.author,
                conversationUuid: input.conversationUuid ?? null,
                conversationTitle: input.conversationTitle?.slice(0, 200) ?? null,
            },
        });
        return view(row);
    }

    /** Правка: по полному uuid или по короткому номеру из подсказки (ассистент правит свою запись). */
    public async update(
        id: string,
        text: string,
        author?: 'assistant' | 'owner',
    ): Promise<IAssistantMemoryView> {
        const row = await this.find(id);
        const clean = cleanMemoryText(text);
        if (!clean) throw new BadRequestException(tl('The note is empty.', 'Заметка пустая.'));
        const updated = await this.prisma.waveAssistantMemory.update({
            where: { uuid: row.uuid },
            data: { text: clean, ...(author ? { author } : {}) },
        });
        return view(updated);
    }

    public async remove(id: string): Promise<void> {
        const row = await this.find(id);
        await this.prisma.waveAssistantMemory.delete({ where: { uuid: row.uuid } });
    }

    public async find(id: string): Promise<WaveAssistantMemory> {
        const clean = id.trim().toLowerCase();
        let row: null | WaveAssistantMemory = null;
        if (/^[0-9a-f-]{36}$/.test(clean)) {
            row = await this.prisma.waveAssistantMemory.findUnique({ where: { uuid: clean } });
        } else if (/^[0-9a-f]{8}$/.test(clean)) {
            // Короткий номер из подсказки: записей не больше MEMORY_LIMIT — ищем среди всех.
            const all = await this.prisma.waveAssistantMemory.findMany({ select: { uuid: true } });
            const matches = all.filter((item) => item.uuid.startsWith(clean));
            if (matches.length === 1)
                row = await this.prisma.waveAssistantMemory.findUnique({
                    where: { uuid: matches[0].uuid },
                });
        }
        if (!row) throw new NotFoundException(tl('Note not found.', 'Заметка не найдена.'));
        return row;
    }
}
