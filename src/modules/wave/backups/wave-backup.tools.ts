import { PrismaClient } from '@prisma/client';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

/**
 * Wave: инструменты резервных копий — pg_dump / pg_restore / psql и служебные действия с базами.
 * Устроено как в nodeservice: восстановление идёт во временную базу, и только целиком удавшаяся
 * копия подменяет рабочую (сбой посередине рабочую базу не трогает).
 *
 * На сервере программы берутся из образа (postgresql-client-18). На локальном стенде их нет —
 * WAVE_PG_DOCKER_IMAGE=postgres:18.4 запускает их во временном контейнере.
 */
export class WaveBackupToolError extends Error {
    constructor(
        public readonly step: string,
        message: string,
    ) {
        super(message);
    }
}

type TPgTool = 'pg_dump' | 'pg_restore' | 'psql';

/** Параметры адреса, которые понимает libpq; остальное (schema= и т. п. от Prisma) pg_dump отвергает. */
const LIBPQ_PARAMS = new Set([
    'sslmode',
    'sslrootcert',
    'sslcert',
    'sslkey',
    'application_name',
    'connect_timeout',
    'options',
]);

export function toolDbUrl(databaseUrl: string, database?: string): string {
    const url = new URL(databaseUrl);
    for (const key of [...url.searchParams.keys()]) {
        if (!LIBPQ_PARAMS.has(key)) url.searchParams.delete(key);
    }
    if (database) url.pathname = `/${encodeURIComponent(database)}`;
    if (process.env.WAVE_PG_DOCKER_IMAGE && ['localhost', '127.0.0.1'].includes(url.hostname)) {
        url.hostname = 'host.docker.internal';
    }
    return url.toString();
}

export function databaseName(databaseUrl: string): string {
    return decodeURIComponent(new URL(databaseUrl).pathname.slice(1)) || 'postgres';
}

interface IRunResult {
    code: number;
    stderr: string;
    stdout: string;
    timedOut: boolean;
}

/** Запуск программы: вход из файла (stdin), выход в файл или в строку. Файлы — потоком, без загрузки в память. */
export async function runPgTool(
    tool: TPgTool,
    args: string[],
    opts: { stdinFile?: string; stdoutFile?: string; timeoutMs?: number } = {},
): Promise<IRunResult> {
    const image = process.env.WAVE_PG_DOCKER_IMAGE;
    const cmd = image ? 'docker' : tool;
    const fullArgs = image ? ['run', '--rm', '-i', image, tool, ...args] : args;

    const child = spawn(cmd, fullArgs, {
        stdio: [opts.stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: { ...process.env, LC_ALL: 'C' },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(
        () => {
            timedOut = true;
            child.kill('SIGKILL');
        },
        opts.timeoutMs ?? 60 * 60_000,
    );

    // stdout и stderr — всегда 'pipe' (см. stdio выше).
    const out = child.stdout!;
    const err = child.stderr!;

    err.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-20_000);
    });

    const tasks: Promise<unknown>[] = [];
    if (opts.stdoutFile) {
        tasks.push(pipeline(out, createWriteStream(opts.stdoutFile)));
    } else {
        out.on('data', (chunk: Buffer) => {
            stdout = (stdout + chunk.toString()).slice(-2_000_000);
        });
    }
    if (opts.stdinFile && child.stdin) {
        // Программа может закрыть вход раньше (ошибка) — это не наша ошибка, причина будет в stderr.
        tasks.push(pipeline(createReadStream(opts.stdinFile), child.stdin).catch(() => undefined));
    }

    const code = await new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (exit) => resolve(exit ?? 1));
    }).finally(() => clearTimeout(timer));
    await Promise.all(tasks).catch(() => undefined);

    return { code, stdout, stderr, timedOut };
}

export const failureText = (result: IRunResult): string =>
    result.stderr.trim().split('\n').filter(Boolean).slice(-6).join('\n').slice(-1500) ||
    (result.timedOut ? 'timed out' : `exit code ${result.code}`);

/** Есть ли в образе программы для копий. */
export async function checkPgTools(): Promise<{ ok: boolean; version: string | null }> {
    try {
        const result = await runPgTool('pg_dump', ['--version'], { timeoutMs: 30_000 });
        return { ok: result.code === 0, version: result.stdout.trim() || null };
    } catch {
        return { ok: false, version: null };
    }
}

export async function pgDump(databaseUrl: string, outFile: string): Promise<void> {
    const result = await runPgTool('pg_dump', ['-Fc', '-d', toolDbUrl(databaseUrl)], {
        stdoutFile: outFile,
    });
    if (result.code !== 0) throw new WaveBackupToolError('dump', failureText(result));
}

/** Восстановить дамп в базу: custom-формат — pg_restore, обычный SQL — psql. */
export async function pgRestoreInto(
    databaseUrl: string,
    dumpFile: string,
    format: 'custom' | 'sql',
): Promise<void> {
    const result =
        format === 'custom'
            ? await runPgTool(
                  'pg_restore',
                  [
                      '--no-owner',
                      '--no-privileges',
                      '--exit-on-error',
                      '-d',
                      toolDbUrl(databaseUrl),
                  ],
                  { stdinFile: dumpFile },
              )
            : await runPgTool(
                  'psql',
                  ['-v', 'ON_ERROR_STOP=1', '-q', '-X', '-d', toolDbUrl(databaseUrl)],
                  { stdinFile: dumpFile },
              );
    if (result.code !== 0) throw new WaveBackupToolError('restore', failureText(result));
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Служебная база для действий с базами: к той, что переименовываем, подключаться нельзя. */
const adminDatabase = (current: string) => (current === 'postgres' ? 'template1' : 'postgres');

async function withClient<T>(url: string, fn: (client: PrismaClient) => Promise<T>): Promise<T> {
    const client = new PrismaClient({ datasourceUrl: url });
    try {
        return await fn(client);
    } finally {
        await client.$disconnect().catch(() => undefined);
    }
}

function prismaUrl(databaseUrl: string, database: string): string {
    const url = new URL(databaseUrl);
    url.pathname = `/${encodeURIComponent(database)}`;
    return url.toString();
}

export async function createDatabase(databaseUrl: string, name: string): Promise<void> {
    const admin = prismaUrl(databaseUrl, adminDatabase(databaseName(databaseUrl)));
    await withClient(admin, async (client) => {
        await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
        // template0 — template1 может быть занят нашим же служебным подключением.
        await client.$executeRawUnsafe(`CREATE DATABASE ${ident(name)} TEMPLATE template0`);
    });
}

export async function dropDatabase(databaseUrl: string, name: string): Promise<void> {
    const admin = prismaUrl(databaseUrl, adminDatabase(databaseName(databaseUrl)));
    await withClient(admin, (client) =>
        client.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`),
    );
}

export async function listDatabases(databaseUrl: string, prefix: string): Promise<string[]> {
    const admin = prismaUrl(databaseUrl, adminDatabase(databaseName(databaseUrl)));
    return withClient(admin, async (client) => {
        const rows = await client.$queryRawUnsafe<{ datname: string }[]>(
            'SELECT datname FROM pg_database ORDER BY datname',
        );
        return rows.map((row) => row.datname).filter((name) => name.startsWith(prefix));
    });
}

/**
 * Куда разворачивать копию: временная база, владелец которой — временная роль без особых прав.
 * Копия (особенно загруженная) — чужой SQL: под такой ролью он не тронет рабочую базу, другие роли
 * и сервер (COPY … TO PROGRAM, DROP DATABASE и т. п. ей запрещены). После удачного разворота
 * всё переходит нашему пользователю, роль удаляется.
 */
export interface IRestoreTarget {
    /** Не удалось — убрать временную базу и роль. */
    discard(): Promise<void>;
    /** Удалось — передать объекты нашему пользователю и удалить роль. */
    finalize(): Promise<void>;
    /** Адрес для pg_restore / psql (временная роль). */
    url: string;
}

export async function createRestoreTarget(
    databaseUrl: string,
    database: string,
): Promise<IRestoreTarget> {
    const admin = prismaUrl(databaseUrl, adminDatabase(databaseName(databaseUrl)));
    const role = `wave_restore_${Date.now()}`;
    const password = randomBytes(24).toString('hex');

    let restricted = true;
    await withClient(admin, async (client) => {
        await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`);
        try {
            await client.$executeRawUnsafe(
                `CREATE ROLE ${ident(role)} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
            );
        } catch {
            // Пользователю панели не дают создавать роли (необычная установка) — разворачиваем от его имени.
            restricted = false;
        }
        await client.$executeRawUnsafe(
            `CREATE DATABASE ${ident(database)} TEMPLATE template0${restricted ? ` OWNER ${ident(role)}` : ''}`,
        );
    });

    const target = new URL(databaseUrl);
    target.pathname = `/${encodeURIComponent(database)}`;
    if (restricted) {
        target.username = role;
        target.password = password;
    }

    const dropRole = () =>
        restricted
            ? withClient(admin, (client) =>
                  client.$executeRawUnsafe(`DROP ROLE IF EXISTS ${ident(role)}`),
              )
            : Promise.resolve(0);

    return {
        url: target.toString(),
        finalize: async () => {
            if (!restricted) return;
            await withClient(prismaUrl(databaseUrl, database), async (client) => {
                await client.$executeRawUnsafe(`REASSIGN OWNED BY ${ident(role)} TO CURRENT_USER`);
                await client.$executeRawUnsafe(`DROP OWNED BY ${ident(role)}`);
            });
            await withClient(admin, (client) =>
                client.$executeRawUnsafe(`ALTER DATABASE ${ident(database)} OWNER TO CURRENT_USER`),
            );
            await dropRole();
        },
        discard: async () => {
            await withClient(admin, (client) =>
                client.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`),
            ).catch(() => undefined);
            await dropRole().catch(() => undefined);
        },
    };
}

/** Подключение к другой базе того же сервера — для проверки и подготовки восстановленной копии. */
export function withDatabase<T>(
    databaseUrl: string,
    database: string,
    fn: (client: PrismaClient) => Promise<T>,
): Promise<T> {
    return withClient(prismaUrl(databaseUrl, database), fn);
}

/** Развёрнутая копия пригодна для панели: есть таблицы Remnawave и хотя бы один администратор. */
export async function checkPanelDatabase(databaseUrl: string, database: string): Promise<boolean> {
    return withDatabase(databaseUrl, database, async (client) => {
        const rows = await client.$queryRawUnsafe<
            { admin: string | null; users: string | null; nodes: string | null }[]
        >(
            `SELECT to_regclass('public.admin')::text AS admin,
                    to_regclass('public.users')::text AS users,
                    to_regclass('public.nodes')::text AS nodes`,
        );
        const tables = rows[0];
        if (!tables?.admin || !tables.users || !tables.nodes) return false;
        const admins = await client.$queryRawUnsafe<{ count: bigint }[]>(
            'SELECT count(*) AS count FROM admin',
        );
        return Number(admins[0]?.count ?? 0) > 0;
    });
}

/**
 * Подмена базы: рабочая → keep, временная → рабочая, в одной транзакции. Открытые сессии рабочей
 * базы (панель) тем временем раз за разом завершает второе подключение — переименованию они мешают.
 */
export async function swapDatabases(
    databaseUrl: string,
    names: { current: string; keep: string; temp: string },
): Promise<void> {
    const admin = prismaUrl(databaseUrl, adminDatabase(names.current));
    await withClient(admin, (main) =>
        withClient(admin, async (killer) => {
            const found = await main.$queryRawUnsafe<{ oid: number }[]>(
                'SELECT oid::int AS oid FROM pg_database WHERE datname = $1',
                names.current,
            );
            const oid = found[0]?.oid;
            if (oid === undefined)
                throw new WaveBackupToolError('swap', `database ${names.current} not found`);

            let renaming = true;
            const terminating = (async () => {
                while (renaming) {
                    await killer
                        .$queryRawUnsafe(
                            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datid = $1 AND pid <> pg_backend_pid()',
                            oid,
                        )
                        .catch(() => undefined);
                    await sleep(100);
                }
            })();
            try {
                await main.$transaction(
                    async (tx) => {
                        await tx.$executeRawUnsafe(
                            `ALTER DATABASE ${ident(names.current)} RENAME TO ${ident(names.keep)}`,
                        );
                        await tx.$executeRawUnsafe(
                            `ALTER DATABASE ${ident(names.temp)} RENAME TO ${ident(names.current)}`,
                        );
                    },
                    { maxWait: 15_000, timeout: 60_000 },
                );
            } catch (error) {
                throw new WaveBackupToolError(
                    'swap',
                    error instanceof Error ? error.message : String(error),
                );
            } finally {
                renaming = false;
                await terminating;
            }
        }),
    );
}
