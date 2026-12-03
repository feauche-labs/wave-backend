import { InjectRedis } from '@songkeys/nestjs-redis';
import axios from 'axios';
import { parse as parseEnv } from 'dotenv';
import Redis from 'ioredis';
import { spawn } from 'node:child_process';
import { createHmac, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, openAsBlob, readFileSync } from 'node:fs';
import {
    chmod,
    copyFile,
    mkdir,
    mkdtemp,
    open,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    statfs,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { ProxyAgent } from 'proxy-agent';

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';

import { configSchema } from '@common/config/app-config';
import { PrismaService } from '@common/database/prisma.service';
import { isProduction } from '@common/utils/startup-app';

import {
    decryptWaveSecret,
    encryptWaveSecret,
    WAVE_ENV_ROW_PREFIX,
    isWaveEnvSecret,
    isWaveEnvKey,
} from '../wave-env';
import { tl } from '../wave-language';
import { WaveRestartService } from '../wave-restart.service';
import { withPremiumEmoji } from '../wave-telegram-emoji';
import {
    decryptBackup,
    encryptBackup,
    formatEnvFile,
    isEncryptedBackup,
    listFilesDeep,
    packDirectory,
    unpackArchive,
} from './wave-backup.archive';
import {
    IWaveBackupSettings,
    normalizeBackupSettings,
    scheduleSlots,
    WAVE_BACKUP_DEFAULTS,
} from './wave-backup.schedule';
import {
    checkPanelDatabase,
    checkPgTools,
    createRestoreTarget,
    databaseName,
    dropDatabase,
    listDatabases,
    pgDump,
    pgRestoreInto,
    swapDatabases,
    WaveBackupToolError,
    withDatabase,
} from './wave-backup.tools';

export type TWaveBackupKind = 'before-restore' | 'manual' | 'schedule' | 'upload';

export interface IWaveBackupMeta {
    createdAt: string;
    encrypted: boolean;
    kind: TWaveBackupKind;
    name: string;
    size: number;
    source: 'remnawave.sh' | 'unknown' | 'wave';
    telegram: { error: string | null; parts: number; sentAt: string | null } | null;
    /** true — копия развёрнута во временную базу и проверена; false — проверка не прошла; null — не проверяли. */
    verified: boolean | null;
    waveVersion: string | null;
}

export interface IWaveBackupJob {
    error: string | null;
    finishedAt: string | null;
    kind: 'create' | 'restore';
    ok: boolean | null;
    startedAt: string;
    /** Что делается сейчас — для строки состояния в интерфейсе. */
    step: string;
}

const SETTINGS_KEY = 'backup.settings';
const STATE_KEY = 'backup.state';
const JOB_KEY = 'wave:backup:job';
const JOB_TTL_S = 6 * 60 * 60;
const ARCHIVE_RE = /\.(tar\.gz|tgz|tar\.gz\.enc)$/;
const SAFE_NAME_RE = /^[\w.-]+$/;
const TELEGRAM_PART = 45 * 1024 * 1024;
const PANEL_ENV_SKIP = /^(DATABASE_URL|REDIS_|__RW_METADATA_|APP_PORT|METRICS_PORT)/;
/** В копиях база и секреты панели: файлы и папка — только для неё самой. */
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;

/** Wave: резервные копии — создание, расписание, Telegram, скачивание, загрузка и восстановление. */
@Injectable()
export class WaveBackupsService {
    private readonly logger = new Logger(WaveBackupsService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly restart: WaveRestartService,
        @InjectRedis() private readonly redis: Redis,
    ) {}

    // ── Где лежат копии ────────────────────────────────────────────────────────────────

    public get dir(): string {
        return (
            process.env.WAVE_BACKUP_DIR ||
            (isProduction()
                ? '/var/lib/wave/backups'
                : resolve(process.cwd(), '.wave-stand/backups'))
        );
    }

    /** Папка на отдельном томе — копии переживут обновление контейнера. null — проверить нельзя (не Linux). */
    public async storageInfo(): Promise<{
        dir: string;
        freeBytes: number | null;
        persistent: boolean | null;
    }> {
        await this.ensureDir();
        let freeBytes: number | null = null;
        try {
            const fs = await statfs(this.dir);
            freeBytes = Number(fs.bavail) * Number(fs.bsize);
        } catch {
            freeBytes = null;
        }
        let persistent: boolean | null = null;
        try {
            const mounts = readFileSync('/proc/self/mountinfo', 'utf8')
                .split('\n')
                .map((line) => line.split(' ')[4])
                .filter((point): point is string => !!point && point !== '/');
            persistent = mounts.some(
                (point) => this.dir === point || this.dir.startsWith(`${point}/`),
            );
        } catch {
            persistent = null;
        }
        return { dir: this.dir, freeBytes, persistent };
    }

    public tools() {
        return checkPgTools();
    }

    // ── Настройки и расписание ─────────────────────────────────────────────────────────

    public async getSettings(): Promise<IWaveBackupSettings> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: SETTINGS_KEY } });
        return normalizeBackupSettings(row?.value ?? WAVE_BACKUP_DEFAULTS);
    }

    public async saveSettings(input: Record<string, unknown>): Promise<IWaveBackupSettings> {
        const current = await this.getSettings();
        const next = normalizeBackupSettings({ ...current, ...input, password: current.password });

        // Пароль: строка — новый, '' — убрать, нет поля — оставить прежний.
        if (typeof input.password === 'string') {
            next.password = input.password
                ? { enc: encryptWaveSecret(input.password, this.appSecret) }
                : null;
        }
        if (next.chat && !/^(-?\d+|@[A-Za-z0-9_]{4,})(:\d+)?$/.test(next.chat)) {
            throw new BadRequestException(tl('Chat ID is not valid', 'ID чата указан неверно'));
        }

        await this.prisma.waveSetting.upsert({
            where: { key: SETTINGS_KEY },
            create: { key: SETTINGS_KEY, value: next as object },
            update: { value: next as object },
        });
        // Отсчёт расписания — с момента сохранения: пропущенный только что «слот» не запускаем сразу.
        await this.setState({ lastScheduledAt: new Date().toISOString() });
        return next;
    }

    public async getState(): Promise<{ lastScheduledAt: string | null }> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: STATE_KEY } });
        const value = (row?.value ?? {}) as { lastScheduledAt?: unknown };
        return {
            lastScheduledAt:
                typeof value.lastScheduledAt === 'string' ? value.lastScheduledAt : null,
        };
    }

    public async setState(state: { lastScheduledAt: string | null }): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key: STATE_KEY },
            create: { key: STATE_KEY, value: state },
            update: { value: state },
        });
    }

    public async nextRunAt(): Promise<string | null> {
        const settings = await this.getSettings();
        return settings.enabled ? scheduleSlots(settings, new Date()).next.toISOString() : null;
    }

    /** Вызывается планировщиком раз в минуту: пора ли делать копию по расписанию. */
    public async runScheduleIfDue(): Promise<void> {
        const settings = await this.getSettings();
        if (!settings.enabled) return;
        const { previous } = scheduleSlots(settings, new Date());
        const { lastScheduledAt } = await this.getState();
        if (lastScheduledAt && new Date(lastScheduledAt) >= previous) return;

        await this.setState({ lastScheduledAt: new Date().toISOString() });
        await this.create('schedule', { wait: true }).catch((error: unknown) =>
            this.logger.warn(
                `Scheduled backup failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
        );
    }

    // ── Состояние задачи (общая для всех процессов — через Redis) ──────────────────────

    public async getJob(): Promise<IWaveBackupJob | null> {
        const raw = await this.redis.get(JOB_KEY);
        return raw ? (JSON.parse(raw) as IWaveBackupJob) : null;
    }

    /** Копия задачи в памяти: начальная настройка базы после восстановления очищает Redis (flushdb). */
    private currentJob: IWaveBackupJob | null = null;

    private async saveJob(job: IWaveBackupJob): Promise<void> {
        this.currentJob = job;
        await this.redis.set(JOB_KEY, JSON.stringify(job), 'EX', JOB_TTL_S);
    }

    private async startJob(kind: IWaveBackupJob['kind']): Promise<void> {
        const current = await this.getJob();
        if (current && current.ok === null) {
            throw new ConflictException(
                tl(
                    'Another backup operation is in progress',
                    'Уже идёт другая операция с копиями — дождитесь её окончания',
                ),
            );
        }
        await this.saveJob({
            kind,
            step: 'start',
            startedAt: new Date().toISOString(),
            finishedAt: null,
            ok: null,
            error: null,
        });
    }

    private async stepJob(step: string): Promise<void> {
        const job = (await this.getJob()) ?? this.currentJob;
        if (job) await this.saveJob({ ...job, step });
    }

    private async finishJob(error: unknown): Promise<void> {
        const job = (await this.getJob()) ?? this.currentJob;
        if (!job) return;
        const message = error ? this.describeError(error) : null;
        await this.saveJob({
            ...job,
            ok: !error,
            error: message,
            finishedAt: new Date().toISOString(),
        });
    }

    // ── Список ─────────────────────────────────────────────────────────────────────────

    public async list(): Promise<IWaveBackupMeta[]> {
        await this.ensureDir();
        const files = (await readdir(this.dir)).filter((name) => ARCHIVE_RE.test(name));
        const items = await Promise.all(files.map((name) => this.readMeta(name)));
        return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    private metaPath(name: string): string {
        return join(this.dir, `${name}.meta.json`);
    }

    private async readMeta(name: string): Promise<IWaveBackupMeta> {
        const file = join(this.dir, name);
        const info = await stat(file);
        try {
            const meta = JSON.parse(await readFile(this.metaPath(name), 'utf8')) as IWaveBackupMeta;
            return { ...meta, name, size: info.size };
        } catch {
            return {
                name,
                size: info.size,
                createdAt: info.mtime.toISOString(),
                kind: 'upload',
                encrypted: name.endsWith('.enc'),
                verified: null,
                source: 'unknown',
                telegram: null,
                waveVersion: null,
            };
        }
    }

    private async writeMeta(meta: IWaveBackupMeta): Promise<void> {
        await writeFile(this.metaPath(meta.name), JSON.stringify(meta, null, 2), {
            mode: PRIVATE_FILE,
        });
    }

    private resolveName(name: string): string {
        if (!SAFE_NAME_RE.test(name) || !ARCHIVE_RE.test(name)) {
            throw new BadRequestException('Invalid backup name');
        }
        const file = join(this.dir, name);
        if (!existsSync(file))
            throw new NotFoundException(tl('Backup not found', 'Копия не найдена'));
        return file;
    }

    public async remove(name: string): Promise<void> {
        const file = this.resolveName(name);
        await rm(file, { force: true });
        await rm(this.metaPath(name), { force: true });
    }

    // ── Создание ───────────────────────────────────────────────────────────────────────

    /** wait=false — запустить и вернуться (кнопка в панели), true — дождаться (расписание, перед восстановлением). */
    public async create(
        kind: TWaveBackupKind,
        opts: { wait: boolean },
    ): Promise<IWaveBackupMeta | null> {
        const tools = await checkPgTools();
        if (!tools.ok) {
            throw new BadRequestException(
                tl(
                    'This build of the panel has no tools for database backups (pg_dump)',
                    'В этой сборке панели нет инструментов для копий базы (pg_dump)',
                ),
            );
        }
        if (kind !== 'before-restore') await this.startJob('create');

        const run = this.createNow(kind).then(
            async (meta) => {
                if (kind !== 'before-restore') await this.finishJob(null);
                return meta;
            },
            async (error: unknown) => {
                this.logger.error(`Backup failed: ${this.describeError(error)}`);
                if (kind !== 'before-restore') await this.finishJob(error);
                throw error;
            },
        );
        if (opts.wait) return run;
        run.catch(() => undefined);
        return null;
    }

    private async createNow(kind: TWaveBackupKind): Promise<IWaveBackupMeta> {
        const settings = await this.getSettings();
        await this.ensureDir();
        const work = await mkdtemp(join(tmpdir(), 'wave-backup-'));
        try {
            const createdAt = new Date();
            const stamp = createdAt.toISOString().replace(/\D/g, '').slice(0, 14);
            const databaseUrl = this.databaseUrl;

            if (kind !== 'before-restore') await this.stepJob('dump');
            const content = join(work, 'content');
            await mkdir(content);
            await pgDump(databaseUrl, join(content, 'database.dump'));

            // Копия перед восстановлением нужна быстро — её не проверяем пробным восстановлением.
            let verified: boolean | null = null;
            if (kind !== 'before-restore') {
                await this.stepJob('verify');
                verified = await this.verifyDump(join(content, 'database.dump'), 'custom');
            }

            await writeFile(join(content, 'panel.env'), formatEnvFile(this.panelEnv()), {
                mode: PRIVATE_FILE,
            });
            await writeFile(
                join(content, 'wave-backup.json'),
                JSON.stringify(
                    {
                        format: 'wave-backup',
                        version: 1,
                        createdAt: createdAt.toISOString(),
                        kind,
                        wave: { version: process.env.__RW_METADATA_VERSION ?? null },
                        database: {
                            file: 'database.dump',
                            format: 'custom',
                            name: databaseName(databaseUrl),
                        },
                        envFile: 'panel.env',
                    },
                    null,
                    2,
                ),
            );

            if (kind !== 'before-restore') await this.stepJob('pack');
            const packed = join(work, 'backup.tar.gz');
            await packDirectory(content, packed);

            const password = settings.password ? this.decryptPassword(settings.password.enc) : null;
            const name = `wave-${stamp}-${kind}.tar.gz${password ? '.enc' : ''}`;
            const target = join(this.dir, name);
            if (password) await encryptBackup(packed, target, password);
            else await this.moveFile(packed, target);

            const meta: IWaveBackupMeta = {
                name,
                createdAt: createdAt.toISOString(),
                kind,
                size: (await stat(target)).size,
                encrypted: !!password,
                verified,
                source: 'wave',
                telegram: null,
                waveVersion: process.env.__RW_METADATA_VERSION ?? null,
            };
            await this.writeMeta(meta);

            if (settings.toTelegram && kind !== 'before-restore') {
                await this.stepJob('telegram');
                meta.telegram = await this.sendToTelegram(target, meta, settings).then(
                    (parts) => ({ sentAt: new Date().toISOString(), parts, error: null }),
                    (error: unknown) => ({
                        sentAt: null,
                        parts: 0,
                        error: this.describeError(error),
                    }),
                );
                await this.writeMeta(meta);
            }

            await this.applyRetention(settings.keep);
            this.logger.log(`Backup created: ${name}`);
            return meta;
        } finally {
            await rm(work, { recursive: true, force: true });
        }
    }

    /** Пробное восстановление во временную базу: копия разворачивается и в ней есть администратор. */
    private async verifyDump(dumpFile: string, format: 'custom' | 'sql'): Promise<boolean> {
        const databaseUrl = this.databaseUrl;
        const temp = this.tempName('verify');
        let target: Awaited<ReturnType<typeof createRestoreTarget>> | null = null;
        try {
            target = await createRestoreTarget(databaseUrl, temp);
            await pgRestoreInto(target.url, dumpFile, format);
            await target.finalize();
            return await checkPanelDatabase(databaseUrl, temp);
        } catch (error) {
            this.logger.warn(`Backup check failed: ${this.describeError(error)}`);
            await target?.discard();
            return false;
        } finally {
            await dropDatabase(databaseUrl, temp).catch(() => undefined);
        }
    }

    private async applyRetention(keep: number): Promise<void> {
        const items = await this.list();
        const regular = items.filter((item) => item.kind === 'schedule' || item.kind === 'manual');
        const safety = items.filter((item) => item.kind === 'before-restore');
        for (const item of [...regular.slice(keep), ...safety.slice(2)]) {
            await this.remove(item.name).catch(() => undefined);
        }
    }

    // ── Telegram ───────────────────────────────────────────────────────────────────────

    private telegramTarget(
        settings: IWaveBackupSettings,
    ): { chat: string; topic: number | undefined } | null {
        const candidates = [
            settings.chat,
            process.env.WAVE_TELEGRAM_DEFAULT_CHAT,
            process.env.TELEGRAM_NOTIFY_SERVICE,
        ];
        const target = candidates.find(
            (value): value is string =>
                !!value &&
                value !== 'change_me' &&
                /^(-?\d+|@[A-Za-z0-9_]{4,})(:\d+)?$/.test(value),
        );
        if (!target) return null;
        const [chat, topic] = target.split(':');
        return { chat, topic: topic ? Number(topic) : undefined };
    }

    /** Файл больше 45 МБ уходит частями (лимит Bot API — 50 МБ). Возвращает число частей. */
    private async sendToTelegram(
        file: string,
        meta: IWaveBackupMeta,
        settings: IWaveBackupSettings,
    ): Promise<number> {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        if (!token)
            throw new Error(tl('Telegram bot token is not set', 'Не задан токен бота Telegram'));
        const target = this.telegramTarget(settings);
        if (!target) throw new Error(tl('Telegram chat is not set', 'Не задан чат Telegram'));

        const apiRoot = process.env.TELEGRAM_BOT_API_ROOT || 'https://api.telegram.org';
        const proxy = process.env.TELEGRAM_BOT_PROXY;
        const agent = proxy ? new ProxyAgent({ getProxyForUrl: () => proxy }) : undefined;

        const blob = await openAsBlob(file);
        const parts = Math.max(1, Math.ceil(blob.size / TELEGRAM_PART));
        const when = new Date(meta.createdAt).toLocaleString('ru-RU', {
            timeZone: settings.timezone,
        });
        const sizeMb = (blob.size / 1024 / 1024).toFixed(1);

        for (let index = 0; index < parts; index++) {
            const partName = parts > 1 ? `${meta.name}.part${index + 1}` : meta.name;
            const lines = [
                tl(
                    `💾 <b>Wave backup</b> · ${when} · ${sizeMb} MB`,
                    `💾 <b>Резервная копия Wave</b> · ${when} · ${sizeMb} МБ`,
                ),
            ];
            if (meta.encrypted)
                lines.push(tl('🔒 Protected with a password', '🔒 Защищена паролем'));
            if (parts > 1) {
                lines.push(
                    tl(
                        `Part ${index + 1} of ${parts}. Join: <code>cat ${meta.name}.part* &gt; ${meta.name}</code>`,
                        `Часть ${index + 1} из ${parts}. Собрать: <code>cat ${meta.name}.part* &gt; ${meta.name}</code>`,
                    ),
                );
            }

            const form = new FormData();
            form.append('chat_id', target.chat);
            if (target.topic) form.append('message_thread_id', String(target.topic));
            form.append('caption', withPremiumEmoji(lines.join('\n')));
            form.append('parse_mode', 'HTML');
            form.append(
                'document',
                blob.slice(index * TELEGRAM_PART, Math.min(blob.size, (index + 1) * TELEGRAM_PART)),
                partName,
            );

            try {
                await axios.post(`${apiRoot}/bot${token}/sendDocument`, form, {
                    timeout: 10 * 60_000,
                    maxBodyLength: Infinity,
                    maxContentLength: Infinity,
                    httpAgent: agent,
                    httpsAgent: agent,
                });
            } catch (error) {
                const description = axios.isAxiosError(error)
                    ? ((error.response?.data as { description?: string } | undefined)
                          ?.description ??
                      error.code ??
                      error.message)
                    : String(error);
                throw new Error(`Telegram: ${description}`);
            }
        }
        return parts;
    }

    // ── Скачивание по одноразовой ссылке ───────────────────────────────────────────────

    /** Ссылка на минуту: браузер скачивает файл сам (с прогрессом), без токена входа в адресе. */
    public downloadLink(name: string): string {
        this.resolveName(name);
        const expires = Date.now() + 60_000;
        const signature = this.sign(`${name}|${expires}`);
        return `/api/wave/backups/download/${encodeURIComponent(name)}?expires=${expires}&signature=${signature}`;
    }

    public openDownload(name: string, expires: string, signature: string) {
        const until = Number(expires);
        const expected = this.sign(`${name}|${until}`);
        const valid =
            Number.isFinite(until) &&
            until > Date.now() &&
            signature.length === expected.length &&
            timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
        if (!valid)
            throw new BadRequestException(
                tl('The link has expired', 'Ссылка устарела — нажмите «Скачать» ещё раз'),
            );
        const file = this.resolveName(name);
        return { stream: createReadStream(file), name };
    }

    private sign(value: string): string {
        return createHmac('sha256', `wave-backup-download|${this.appSecret}`)
            .update(value)
            .digest('hex');
    }

    // ── Загрузка своей копии (в том числе от remnawave.sh) ─────────────────────────────

    public async upload(tmpFile: string, originalName: string): Promise<IWaveBackupMeta> {
        await this.ensureDir();
        const clean =
            basename(originalName)
                .replace(/[^\w.-]+/g, '_')
                .slice(-80) || 'backup.tar.gz';
        const encrypted = await isEncryptedBackup(tmpFile).catch(() => false);
        const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
        let name = `upload-${stamp}-${clean}`;
        if (encrypted && !name.endsWith('.enc'))
            name = `${name.replace(ARCHIVE_RE, '')}.tar.gz.enc`;
        if (!ARCHIVE_RE.test(name)) name = `${name}.tar.gz`;

        let source: IWaveBackupMeta['source'] = 'unknown';
        if (!encrypted) {
            const probe = await this.inspect(tmpFile, null).catch((error: unknown) => {
                throw new BadRequestException(
                    tl(
                        `This file does not look like a panel backup: ${this.describeError(error)}`,
                        `Файл не похож на копию панели: ${this.describeError(error)}`,
                    ),
                );
            });
            source = probe.source;
            await rm(probe.work, { recursive: true, force: true });
        } else {
            source = 'wave';
        }

        const target = join(this.dir, name);
        await this.moveFile(tmpFile, target);
        const meta: IWaveBackupMeta = {
            name,
            createdAt: new Date().toISOString(),
            kind: 'upload',
            size: (await stat(target)).size,
            encrypted,
            verified: null,
            source,
            telegram: null,
            waveVersion: null,
        };
        await this.writeMeta(meta);
        return meta;
    }

    /**
     * Разобрать копию: расшифровать, распаковать и найти дамп базы и .env.
     * Wave — wave-backup.json + database.dump; remnawave.sh — дамп *.sql / *.sql.gz и .env.
     */
    private async inspect(
        file: string,
        password: string | null,
    ): Promise<{
        dump: string;
        env: Record<string, string> | null;
        format: 'custom' | 'sql';
        source: IWaveBackupMeta['source'];
        work: string;
    }> {
        const work = await mkdtemp(join(tmpdir(), 'wave-restore-'));
        try {
            let archive = file;
            if (await isEncryptedBackup(file)) {
                if (!password) throw new WaveBackupToolError('password', 'password required');
                archive = join(work, 'backup.tar.gz');
                await decryptBackup(file, archive, password);
            }
            const content = join(work, 'content');
            await mkdir(content);
            await unpackArchive(archive, content);
            const files = await listFilesDeep(content);

            const manifest = files.find((f) => basename(f) === 'wave-backup.json');
            if (manifest) {
                const info = JSON.parse(await readFile(manifest, 'utf8')) as {
                    database?: { file?: string; format?: string };
                    envFile?: string;
                };
                const base = join(manifest, '..');
                const dump = join(base, info.database?.file ?? 'database.dump');
                const envFile = join(base, info.envFile ?? 'panel.env');
                return {
                    work,
                    source: 'wave',
                    dump,
                    format: info.database?.format === 'sql' ? 'sql' : 'custom',
                    env: existsSync(envFile) ? parseEnv(await readFile(envFile)) : null,
                };
            }

            // Копия скрипта remnawave.sh: temp_<время>/database.sql (pg_dump --clean --if-exists) и .env панели.
            // Дампы ботов (telegram-bots/…) и прочие .sql не берём; сырой том базы (database-volume) не поддерживаем.
            const relative = (f: string) => f.slice(content.length + 1);
            const candidates = files.filter(
                (f) =>
                    /\.(sql|dump|sql\.gz)$/.test(f) &&
                    !/(^|\/)(telegram-bots|caddy|traefik)\//.test(relative(f)),
            );
            const priority = [
                'database.sql',
                'db_backup.sql',
                'backup.sql',
                'dump.sql',
                'database.sql.gz',
                'db_backup.sql.gz',
            ];
            const dumpFile =
                priority.map((n) => candidates.find((f) => basename(f) === n)).find(Boolean) ??
                candidates[0];
            if (!dumpFile) {
                const volumeOnly = files.some((f) => relative(f).includes('database-volume/'));
                throw new WaveBackupToolError(
                    'inspect',
                    volumeOnly
                        ? 'volume-only backup (database-volume) is not supported — make a backup with an SQL dump'
                        : 'no database dump inside',
                );
            }
            let dump = dumpFile;
            if (dumpFile.endsWith('.gz')) {
                dump = join(work, 'database.sql');
                await pipeline(createReadStream(dumpFile), createGunzip(), createWriteStream(dump));
            }
            const head = Buffer.alloc(5);
            const handle = await open(dump, 'r');
            await handle.read(head, 0, 5, 0);
            await handle.close();
            const format = head.toString() === 'PGDMP' ? 'custom' : 'sql';
            if (format === 'sql')
                dump = await this.stripOwnership(dump, join(work, 'database.clean.sql'));

            // .env панели — ближайший к корню (не из caddy/ и не из ботов).
            const envFile = files
                .filter(
                    (f) =>
                        basename(f) === '.env' &&
                        !/(^|\/)(telegram-bots|caddy|traefik)\//.test(relative(f)),
                )
                .sort((x, y) => relative(x).split('/').length - relative(y).split('/').length)[0];
            return {
                work,
                source: 'remnawave.sh',
                dump,
                format,
                env: envFile ? parseEnv(await readFile(envFile)) : null,
            };
        } catch (error) {
            await rm(work, { recursive: true, force: true });
            throw error;
        }
    }

    /**
     * Обычный SQL-дамп другой установки — чужой текст, его выполняет psql. Убираем:
     * — владельцев и права (OWNER TO remnawave… — у нас такой роли может не быть, psql встал бы на ошибке);
     * — служебные команды psql (\\! — запуск программ, \\o |…, \\copy … program, \\connect и т. п.),
     *   кроме данных внутри COPY … FROM stdin (там строки могут начинаться с «\\»).
     */
    private async stripOwnership(input: string, output: string): Promise<string> {
        const reader = createInterface({ input: createReadStream(input), crlfDelay: Infinity });
        const writer = createWriteStream(output);
        const ownership =
            /^(ALTER\s.+\sOWNER TO\s.+;|GRANT\s.+;|REVOKE\s.+;|ALTER DEFAULT PRIVILEGES\s.+;)\s*$/;
        let inCopy = false;
        for await (const line of reader) {
            if (inCopy) {
                if (line === '\\.') inCopy = false;
            } else if (/^COPY\s.+\sFROM stdin;\s*$/.test(line)) {
                inCopy = true;
            } else if (/^\s*\\/.test(line) || ownership.test(line)) {
                continue;
            }
            if (!writer.write(`${line}\n`))
                await new Promise<void>((r) => writer.once('drain', () => r()));
        }
        await new Promise<void>((resolveEnd, reject) =>
            writer.end((error?: Error | null) => (error ? reject(error) : resolveEnd())),
        );
        return output;
    }

    // ── Восстановление ─────────────────────────────────────────────────────────────────

    public async restore(
        name: string,
        input: { adminPassword?: unknown; confirm?: unknown; password?: unknown },
        adminUuid: string,
    ): Promise<void> {
        const file = this.resolveName(name);
        if (input.confirm !== 'ВОССТАНОВИТЬ' && input.confirm !== 'RESTORE') {
            throw new BadRequestException(
                tl('Type RESTORE to confirm', 'Чтобы подтвердить, введите ВОССТАНОВИТЬ'),
            );
        }
        if (
            typeof input.adminPassword !== 'string' ||
            !(await this.checkAdminPassword(adminUuid, input.adminPassword))
        ) {
            throw new BadRequestException(tl('Wrong panel password', 'Неверный пароль от панели'));
        }
        const password =
            typeof input.password === 'string' && input.password ? input.password : null;
        if ((await isEncryptedBackup(file)) && !password) {
            throw new BadRequestException(
                tl('Enter the backup password', 'Введите пароль от копии'),
            );
        }

        await this.startJob('restore');
        void this.restoreNow(file, password).then(
            () => this.finishJob(null),
            async (error: unknown) => {
                this.logger.error(`Restore failed: ${this.describeError(error)}`);
                await this.finishJob(error);
            },
        );
    }

    private async restoreNow(file: string, password: string | null): Promise<void> {
        await this.stepJob('inspect');
        const backup = await this.inspect(file, password);
        try {
            await this.stepJob('safety');
            // Копия текущего состояния — чтобы можно было вернуться, если восстановили не то.
            await this.create('before-restore', { wait: true });

            const databaseUrl = this.databaseUrl;
            const current = databaseName(databaseUrl);
            const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
            const temp = `${current}_restore_${stamp}`;
            const keep = `${current}_pre_restore_${stamp}`;

            await this.stepJob('restore');
            const target = await createRestoreTarget(databaseUrl, temp);
            try {
                await pgRestoreInto(target.url, backup.dump, backup.format);
                await target.finalize();
                if (!(await checkPanelDatabase(databaseUrl, temp))) {
                    throw new WaveBackupToolError(
                        'check',
                        'restored database has no panel tables or admin',
                    );
                }
                await this.adoptIfForeign(databaseUrl, temp, backup.env);

                await this.stepJob('swap');
                await this.restart.enterMaintenance('restore');
                try {
                    await swapDatabases(databaseUrl, { current, temp, keep });
                } catch (error) {
                    await this.restart.leaveMaintenance();
                    throw error;
                }
            } catch (error) {
                await target.discard();
                throw error;
            }

            // Одна прежняя база остаётся на случай отката, более старые — удаляем.
            for (const old of await listDatabases(databaseUrl, `${current}_pre_restore_`).catch(
                () => [],
            )) {
                if (old !== keep) await dropDatabase(databaseUrl, old).catch(() => undefined);
            }

            // Копия могла быть от более старой версии (или от Remnawave) — догоняем структуру базы,
            // как при запуске контейнера: миграции и начальные настройки.
            await this.stepJob('migrate');
            await this.migrateDatabase();

            await this.stepJob('restart');
            await this.finishJob(null);
            await this.restart.requestRestart('restore');
        } finally {
            await rm(backup.work, { recursive: true, force: true });
        }
    }

    private async migrateDatabase(): Promise<void> {
        const prisma = resolve(process.cwd(), 'node_modules/.bin/prisma');
        for (const args of [
            ['migrate', 'deploy'],
            ['db', 'seed'],
        ]) {
            const result = await new Promise<{ code: number; output: string }>((done) => {
                const child = spawn(prisma, args, { cwd: process.cwd(), env: process.env });
                let output = '';
                child.stdout.on(
                    'data',
                    (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000)),
                );
                child.stderr.on(
                    'data',
                    (chunk: Buffer) => (output = (output + chunk.toString()).slice(-4000)),
                );
                child.on('error', (error) => done({ code: 1, output: error.message }));
                child.on('close', (code) => done({ code: code ?? 1, output }));
            });
            if (result.code !== 0) {
                throw new WaveBackupToolError(
                    'migrate',
                    result.output.trim().split('\n').slice(-4).join(' '),
                );
            }
        }
    }

    /**
     * Копия с другой панели (другой APP_SECRET): пароли администраторов и зашифрованные настройки
     * сделаны другим ключом. Вход оставляем нынешний, секреты настроек перешифровываем.
     */
    private async adoptIfForeign(
        databaseUrl: string,
        temp: string,
        env: Record<string, string> | null,
    ): Promise<void> {
        const foreignSecret = env?.APP_SECRET;
        if (!foreignSecret || foreignSecret === this.appSecret) return;

        const admins = await this.prisma.admin.findMany();
        await withDatabase(databaseUrl, temp, async (client) => {
            await client.$transaction(async (tx) => {
                // Копия Remnawave (или старой версии) может не иметь таблиц Wave и passkeys — их создадут
                // миграции уже после восстановления. Чего нет, то и не трогаем.
                const hasTable = async (name: string) => {
                    const rows = await tx.$queryRawUnsafe<{ t: null | string }[]>(
                        `SELECT to_regclass('public.${name}')::text AS t`,
                    );
                    return Boolean(rows[0]?.t);
                };
                if (await hasTable('passkeys')) await tx.$executeRawUnsafe('DELETE FROM passkeys');
                await tx.$executeRawUnsafe('DELETE FROM admin');
                for (const admin of admins) {
                    await tx.$executeRawUnsafe(
                        'INSERT INTO admin (uuid, username, password_hash, role, created_at, updated_at) VALUES ($1::uuid, $2, $3, $4, $5, $6)',
                        admin.uuid,
                        admin.username,
                        admin.passwordHash,
                        admin.role,
                        admin.createdAt,
                        admin.updatedAt,
                    );
                }
                if (!(await hasTable('wave_settings'))) return;
                const rows = await tx.$queryRawUnsafe<{ key: string; value: unknown }[]>(
                    `SELECT key, value FROM wave_settings WHERE key LIKE '${WAVE_ENV_ROW_PREFIX}%'`,
                );
                for (const row of rows) {
                    const key = row.key.slice(WAVE_ENV_ROW_PREFIX.length);
                    const enc = (row.value as { enc?: unknown } | null)?.enc;
                    if (!isWaveEnvKey(key) || !isWaveEnvSecret(key) || typeof enc !== 'string')
                        continue;
                    try {
                        const plain = decryptWaveSecret(enc, foreignSecret);
                        await tx.$executeRawUnsafe(
                            'UPDATE wave_settings SET value = $2::jsonb WHERE key = $1',
                            row.key,
                            JSON.stringify({ enc: encryptWaveSecret(plain, this.appSecret) }),
                        );
                    } catch {
                        await tx.$executeRawUnsafe(
                            'DELETE FROM wave_settings WHERE key = $1',
                            row.key,
                        );
                    }
                }
                // Ключи и вход подписки ассистента — тоже ключом этой панели; не расшифровался — провайдер отключается.
                const assistant = await tx.$queryRawUnsafe<{ value: unknown }[]>(
                    `SELECT value FROM wave_settings WHERE key = 'assistant:providers'`,
                );
                const stored = assistant[0]?.value as
                    | { providers?: Record<string, { secret?: { enc?: unknown } }> }
                    | undefined;
                if (stored?.providers) {
                    for (const [name, provider] of Object.entries(stored.providers)) {
                        const enc = provider?.secret?.enc;
                        try {
                            if (typeof enc !== 'string') throw new Error('no secret');
                            provider.secret = {
                                enc: encryptWaveSecret(
                                    decryptWaveSecret(enc, foreignSecret),
                                    this.appSecret,
                                ),
                            };
                        } catch {
                            delete stored.providers[name];
                        }
                    }
                    await tx.$executeRawUnsafe(
                        `UPDATE wave_settings SET value = $1::jsonb WHERE key = 'assistant:providers'`,
                        JSON.stringify(stored),
                    );
                }
            });
        });
    }

    private async checkAdminPassword(adminUuid: string, password: string): Promise<boolean> {
        const admin = await this.prisma.admin.findUnique({ where: { uuid: adminUuid } });
        if (!admin) return false;
        const [salt, hash] = admin.passwordHash.split(':');
        if (!salt || !hash) return false;
        const hmac = createHmac('sha256', this.appSecret).update(password).digest();
        const derived = await new Promise<Buffer>((resolveKey, reject) =>
            scrypt(hmac.toString('hex'), salt, 64, (error, key) =>
                error ? reject(error) : resolveKey(key),
            ),
        );
        const calculated = Buffer.from(derived.toString('hex'));
        const stored = Buffer.from(hash);
        return calculated.length === stored.length && timingSafeEqual(calculated, stored);
    }

    // ── Мелочи ─────────────────────────────────────────────────────────────────────────

    private get databaseUrl(): string {
        const url = process.env.DATABASE_URL;
        if (!url) throw new Error('DATABASE_URL is not set');
        return url;
    }

    private get appSecret(): string {
        const secret = process.env.APP_SECRET;
        if (!secret) throw new Error('APP_SECRET is not set');
        return secret;
    }

    private withDb(databaseUrl: string, database: string): string {
        const url = new URL(databaseUrl);
        url.pathname = `/${encodeURIComponent(database)}`;
        return url.toString();
    }

    private tempName(kind: string): string {
        const current = databaseName(this.databaseUrl);
        return `${current.slice(0, 30)}_${kind}_${Date.now()}`;
    }

    private decryptPassword(enc: string): string {
        return decryptWaveSecret(enc, this.appSecret);
    }

    /** Значения .env панели для копии: всё, что знает схема, кроме привязанного к этому серверу. */
    private panelEnv(): Record<string, string> {
        const keys = Object.keys(configSchema.shape) as string[];
        const values: Record<string, string> = {};
        for (const key of keys) {
            const value = process.env[key];
            if (value !== undefined && !PANEL_ENV_SKIP.test(key)) values[key] = value;
        }
        return values;
    }

    private async moveFile(from: string, to: string): Promise<void> {
        try {
            await rename(from, to);
        } catch {
            // Другой диск (временная папка и том с копиями) — копируем.
            await copyFile(from, to);
            await rm(from, { force: true });
        }
        // В копии база и секреты панели — читать может только сама панель.
        await chmod(to, PRIVATE_FILE);
    }

    /** Папка копий — только для панели (0700). Права ставим и на уже существующую папку. */
    private async ensureDir(): Promise<void> {
        await mkdir(this.dir, { recursive: true, mode: PRIVATE_DIR });
        await chmod(this.dir, PRIVATE_DIR).catch(() => undefined);
    }

    private describeError(error: unknown): string {
        if (error instanceof WaveBackupToolError) {
            const steps: Record<string, string> = {
                dump: tl('Database dump failed', 'Не удалось снять копию базы'),
                restore: tl('Restoring the database failed', 'Не удалось развернуть копию базы'),
                password: tl(
                    'Wrong backup password or damaged file',
                    'Неверный пароль от копии или файл повреждён',
                ),
                check: tl(
                    'The backup has no panel data (no admin or tables)',
                    'В копии нет данных панели (нет администратора или таблиц)',
                ),
                swap: tl(
                    'Could not switch to the restored database',
                    'Не удалось переключиться на восстановленную базу',
                ),
                inspect: tl(
                    'No database dump found in the archive',
                    'В архиве не найден дамп базы',
                ),
                archive: tl('Could not read the archive', 'Не удалось прочитать архив'),
                migrate: tl(
                    'Database restored, but updating its structure failed — restart the panel container',
                    'База восстановлена, но обновить её структуру не удалось — перезапустите контейнер панели',
                ),
            };
            return `${steps[error.step] ?? error.step}: ${error.message}`;
        }
        if (error instanceof Error) return error.message;
        return String(error);
    }
}
