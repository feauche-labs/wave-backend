import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { parseDisabledHeaders, storedDisabledHeaders } from './wave-response-headers.logic';

const KEY = 'subscription.disabledResponseHeaders';

/** Выключенные заголовки ответа подписки — в настройках Wave (попадают в резервную копию), таблицу Ремны не трогаем. */
@Injectable()
export class WaveResponseHeadersService {
    constructor(private readonly prisma: PrismaService) {}

    public async getDisabled(): Promise<Record<string, string>> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: KEY } });
        return storedDisabledHeaders(row?.value);
    }

    public async saveDisabled(body: unknown): Promise<Record<string, string>> {
        const parsed = parseDisabledHeaders(body);
        if ('error' in parsed) throw new BadRequestException(parsed.error);
        const value = { headers: parsed.headers } as never;
        await this.prisma.waveSetting.upsert({
            where: { key: KEY },
            create: { key: KEY, value },
            update: { value },
        });
        return parsed.headers;
    }
}
