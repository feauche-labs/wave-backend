import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveProviderIconsService } from '../billing/wave-provider-icons.service';
import { IWaveSite, parseSites, storedSites } from './wave-sites.logic';

/**
 * Wave: свои сайты. Список — в настройках панели (попадает в резервную копию). Значок каждого сайта панель берёт
 * с самого сайта тем же путём, что и значки провайдеров (браузер к чужим сайтам не ходит), и хранит отдельной
 * записью — одновременные загрузки не затирают друг друга. Значок обновляется раз в неделю, неудача — через 6 часов.
 */

const KEY = 'sites.custom';
const ICON_PREFIX = 'sites.icon:';
const ICON_TTL_MS = 7 * 86_400_000;
const RETRY_MS = 6 * 3_600_000;

interface IStoredIcon {
    at: string;
    /** Картинка data:…; null — значка не нашли. */
    data: null | string;
    /** С какой ссылки искали — ссылку поменяли, ищем заново. */
    url: string;
}

export interface IWaveSiteView extends IWaveSite {
    icon: null | string;
    /** Значок ищем прямо сейчас. */
    pending: boolean;
}

@Injectable()
export class WaveSitesService {
    private readonly logger = new Logger(WaveSitesService.name);
    private readonly running = new Set<string>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly icons: WaveProviderIconsService,
    ) {}

    /** Сайты со значками; у кого значка нет, он устарел или ссылка сменилась — ищем в фоне. */
    public async list(): Promise<IWaveSiteView[]> {
        const [row, iconRows] = await Promise.all([
            this.prisma.waveSetting.findUnique({ where: { key: KEY } }),
            this.prisma.waveSetting.findMany({ where: { key: { startsWith: ICON_PREFIX } } }),
        ]);
        const icons = new Map(
            iconRows.map((icon) => [
                icon.key.slice(ICON_PREFIX.length),
                icon.value as unknown as IStoredIcon,
            ]),
        );
        return storedSites(row?.value).map((site) => {
            const entry = icons.get(site.id);
            const same = !!entry && entry.url === site.url;
            const age = entry ? Date.now() - Date.parse(entry.at) : Infinity;
            if (!same || age > (entry?.data ? ICON_TTL_MS : RETRY_MS)) this.refresh(site);
            return {
                ...site,
                icon: same ? (entry?.data ?? null) : null,
                pending: this.running.has(site.id),
            };
        });
    }

    /** Сохранить список целиком; значки убранных сайтов — прочь. */
    public async save(body: unknown): Promise<IWaveSiteView[]> {
        const parsed = parseSites(body);
        if ('error' in parsed) throw new BadRequestException(parsed.error);
        const value = { items: parsed.items } as never;
        await this.prisma.waveSetting.upsert({
            where: { key: KEY },
            create: { key: KEY, value },
            update: { value },
        });
        await this.prisma.waveSetting.deleteMany({
            where: {
                key: { startsWith: ICON_PREFIX },
                NOT: { key: { in: parsed.items.map((site) => `${ICON_PREFIX}${site.id}`) } },
            },
        });
        return this.list();
    }

    private refresh(site: IWaveSite) {
        if (this.running.has(site.id)) return;
        this.running.add(site.id);
        void this.icons
            .preview(site.url, null)
            .then(async (result) => {
                const key = `${ICON_PREFIX}${site.id}`;
                const value = {
                    at: new Date().toISOString(),
                    data: result.iconDataUrl,
                    url: site.url,
                } satisfies IStoredIcon as never;
                // Сайт успели убрать — значок не сохраняем.
                const current = storedSites(
                    (await this.prisma.waveSetting.findUnique({ where: { key: KEY } }))?.value,
                );
                if (!current.some((item) => item.id === site.id && item.url === site.url)) return;
                await this.prisma.waveSetting.upsert({
                    where: { key },
                    create: { key, value },
                    update: { value },
                });
            })
            .catch((error: unknown) => this.logger.debug(`site icon ${site.id}: ${String(error)}`))
            .finally(() => this.running.delete(site.id));
    }
}
