import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

/** Папки нод: только группировка в панели, в саму ноду (и в Remnawave) ничего не пишется. */
export interface IWaveNodeFolders {
    folders: { id: string; name: string }[];
    /** Нода → папка. Ноды без записи — вне папок. */
    placement: Record<string, string>;
    /**
     * Порядок верхнего уровня списка: папки («folder:<id>») вперемешку с нодами вне папок (uuid), как в nodeservice.
     * Ноды внутри папки идут в порядке Ремны.
     */
    rootOrder: string[];
}

const KEY = 'nodes.folders';
const MAX_FOLDERS = 50;
const MAX_NAME = 60;
const MAX_ROOT = 5000;

const empty = (): IWaveNodeFolders => ({ folders: [], placement: {}, rootOrder: [] });

const NODE_ID = /^[0-9a-f-]{36}$/i;

@Injectable()
export class WaveNodeFoldersService {
    constructor(private readonly prisma: PrismaService) {}

    public async get(): Promise<IWaveNodeFolders> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: KEY } });
        const value = (row?.value ?? null) as IWaveNodeFolders | null;
        if (!value || !Array.isArray(value.folders)) return empty();
        // Ноды удалили — их места в папках убираем при чтении.
        const nodes = new Set(
            (await this.prisma.nodes.findMany({ select: { uuid: true } })).map((n) => n.uuid),
        );
        const ids = new Set(value.folders.map((folder) => folder.id));
        const placement = Object.fromEntries(
            Object.entries(value.placement ?? {}).filter(
                ([node, folder]) => nodes.has(node) && ids.has(folder),
            ),
        );
        const rootOrder = (Array.isArray(value.rootOrder) ? value.rootOrder : []).filter((id) =>
            id.startsWith('folder:') ? ids.has(id.slice(7)) : nodes.has(id) && !placement[id],
        );
        return { folders: value.folders, placement, rootOrder };
    }

    /** Сохранить целиком (порядок папок, названия, кто в какой папке) — после проверки. */
    public async save(input: unknown): Promise<IWaveNodeFolders> {
        const raw = (input && typeof input === 'object' ? input : {}) as Partial<IWaveNodeFolders>;
        const folders = Array.isArray(raw.folders) ? raw.folders : [];
        if (folders.length > MAX_FOLDERS) {
            throw new BadRequestException(`No more than ${MAX_FOLDERS} folders`);
        }
        const clean = folders.map((folder) => {
            const name = typeof folder?.name === 'string' ? folder.name.trim() : '';
            if (!name || name.length > MAX_NAME) {
                throw new BadRequestException(`Folder name: 1–${MAX_NAME} characters`);
            }
            const id =
                typeof folder.id === 'string' && /^[\w-]{1,64}$/.test(folder.id)
                    ? folder.id
                    : randomUUID();
            return { id, name };
        });
        const ids = new Set(clean.map((folder) => folder.id));
        const placement = Object.fromEntries(
            Object.entries(raw.placement && typeof raw.placement === 'object' ? raw.placement : {})
                .filter(
                    ([node, folder]) =>
                        NODE_ID.test(node) && typeof folder === 'string' && ids.has(folder),
                )
                .map(([node, folder]) => [node, folder as string]),
        );
        const rootOrder = [
            ...new Set(
                (Array.isArray(raw.rootOrder) ? raw.rootOrder : [])
                    .filter((id): id is string => typeof id === 'string')
                    .filter((id) =>
                        id.startsWith('folder:') ? ids.has(id.slice(7)) : NODE_ID.test(id),
                    ),
            ),
        ].slice(0, MAX_ROOT);
        const value = { folders: clean, placement, rootOrder };
        await this.prisma.waveSetting.upsert({
            where: { key: KEY },
            create: { key: KEY, value: value as unknown as Prisma.InputJsonValue },
            update: { value: value as unknown as Prisma.InputJsonValue },
        });
        return this.get();
    }
}
