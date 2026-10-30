import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, open, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import { WaveBackupToolError } from './wave-backup.tools';

const scryptAsync = promisify(scrypt) as (
    password: string,
    salt: Buffer,
    keylen: number,
    options: { N: number; maxmem: number; p: number; r: number },
) => Promise<Buffer>;

/**
 * Шифрование копии паролем: «WAVEBK1\n» + соль 16 + iv 12 + шифротекст AES-256-GCM + тег 16.
 * Ключ — scrypt(пароль). Файл обрабатывается потоком: копия в сотни мегабайт не грузится в память.
 */
const MAGIC = Buffer.from('WAVEBK1\n');
const HEADER = MAGIC.length + 16 + 12;
const TAG = 16;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export async function isEncryptedBackup(file: string): Promise<boolean> {
    const handle = await open(file, 'r');
    try {
        const head = Buffer.alloc(MAGIC.length);
        await handle.read(head, 0, MAGIC.length, 0);
        return head.equals(MAGIC);
    } finally {
        await handle.close();
    }
}

export async function encryptBackup(
    input: string,
    output: string,
    password: string,
): Promise<void> {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await scryptAsync(password, salt, 32, SCRYPT);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    // Только для панели: в копии база и секреты.
    await writeFile(output, Buffer.concat([MAGIC, salt, iv]), { mode: 0o600 });
    await pipeline(createReadStream(input), cipher, createWriteStream(output, { flags: 'a' }));
    await appendFile(output, cipher.getAuthTag());
}

export async function decryptBackup(
    input: string,
    output: string,
    password: string,
): Promise<void> {
    const { size } = await stat(input);
    if (size < HEADER + TAG) throw new WaveBackupToolError('decrypt', 'file is too small');

    const handle = await open(input, 'r');
    const head = Buffer.alloc(HEADER);
    const tag = Buffer.alloc(TAG);
    try {
        await handle.read(head, 0, HEADER, 0);
        await handle.read(tag, 0, TAG, size - TAG);
    } finally {
        await handle.close();
    }
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new WaveBackupToolError('decrypt', 'not an encrypted Wave backup');
    }

    const salt = head.subarray(MAGIC.length, MAGIC.length + 16);
    const iv = head.subarray(MAGIC.length + 16, HEADER);
    const key = await scryptAsync(password, salt, 32, SCRYPT);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
        await pipeline(
            createReadStream(input, { start: HEADER, end: size - TAG - 1 }),
            decipher,
            createWriteStream(output),
        );
    } catch {
        throw new WaveBackupToolError('password', 'wrong password or damaged file');
    }
}

function runTar(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn('tar', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-4000);
        });
        child.on('error', reject);
        child.on('close', (code) =>
            code === 0
                ? resolve()
                : reject(new WaveBackupToolError('archive', stderr.trim() || `tar exit ${code}`)),
        );
    });
}

/** Упаковать содержимое папки в tar.gz (без самой папки в путях). */
export async function packDirectory(dir: string, output: string): Promise<void> {
    const entries = await readdir(dir);
    await runTar(['-czf', output, '-C', dir, '--', ...entries]);
}

/** Распаковать архив в папку: без владельцев и прав из архива, абсолютные пути tar обрезает сам. */
export async function unpackArchive(file: string, dir: string): Promise<void> {
    await runTar(['-xzf', file, '-C', dir, '--no-same-owner', '--no-same-permissions']);
}

/** Все файлы в папке рекурсивно — чтобы найти дамп в архиве с любой вложенностью. */
export async function listFilesDeep(dir: string, depth = 4): Promise<string[]> {
    const result: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory() && depth > 0)
            result.push(...(await listFilesDeep(full, depth - 1)));
        else if (entry.isFile()) result.push(full);
    }
    return result;
}

/** .env в виде строк KEY="value" — значения экранированы, чтобы переносы и кавычки не ломали файл. */
export function formatEnvFile(values: Record<string, string>): string {
    return (
        Object.entries(values)
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join('\n') + '\n'
    );
}
