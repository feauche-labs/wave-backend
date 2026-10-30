import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { tl } from './wave-language';

const scryptAsync = promisify(scrypt) as (
    password: string,
    salt: string,
    keylen: number,
) => Promise<Buffer>;

const SETUP_KEY = 'setup.done';
/** Как при регистрации администратора в Remnawave. */
const STRONG_PASSWORD = /^(?=.*?[A-Z])(?=.*?[a-z])(?=.*?[0-9]).{24,}$/;
const USERNAME = /^[A-Za-z0-9_.-]{3,64}$/;

/**
 * Wave: первая настройка — отметка «пройдена» на сервере (чтобы окно не всплывало на каждом устройстве)
 * и смена логина и пароля администратора (в Remnawave это только через консоль).
 * Хеш пароля — тот же, что в AuthService: scrypt(HMAC(APP_SECRET, пароль), соль).
 */
@Injectable()
export class WaveSetupService {
    constructor(private readonly prisma: PrismaService) {}

    public async isDone(): Promise<boolean> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: SETUP_KEY } });
        return !!row;
    }

    public async markDone(): Promise<void> {
        const value = { at: new Date().toISOString() };
        await this.prisma.waveSetting.upsert({
            where: { key: SETUP_KEY },
            create: { key: SETUP_KEY, value },
            update: { value },
        });
    }

    /** Вернёт true, если сменился логин, — тогда нужно войти заново. */
    public async changeCredentials(
        adminUuid: string,
        input: { currentPassword?: unknown; newPassword?: unknown; username?: unknown },
    ): Promise<{ usernameChanged: boolean }> {
        const admin = await this.prisma.admin.findUnique({ where: { uuid: adminUuid } });
        if (!admin) throw new BadRequestException('Admin not found');

        if (
            typeof input.currentPassword !== 'string' ||
            !(await this.verify(input.currentPassword, admin.passwordHash))
        ) {
            throw new BadRequestException(
                tl('Current password is wrong', 'Текущий пароль указан неверно'),
            );
        }

        const username =
            typeof input.username === 'string' ? input.username.trim() : admin.username;
        if (!USERNAME.test(username)) {
            throw new BadRequestException(
                tl(
                    'Login: 3–64 Latin letters, digits, dot, dash or underscore',
                    'Логин: 3–64 символа — латинские буквы, цифры, точка, дефис или подчёркивание',
                ),
            );
        }

        const newPassword =
            typeof input.newPassword === 'string' && input.newPassword ? input.newPassword : null;
        if (newPassword && !STRONG_PASSWORD.test(newPassword)) {
            throw new BadRequestException(
                tl(
                    'Password: at least 24 characters with uppercase and lowercase letters and digits',
                    'Пароль: не короче 24 символов, с заглавными и строчными буквами и цифрами',
                ),
            );
        }

        if (username !== admin.username) {
            const taken = await this.prisma.admin.findUnique({ where: { username } });
            if (taken)
                throw new BadRequestException(tl('This login is taken', 'Такой логин уже занят'));
        }

        await this.prisma.admin.update({
            where: { uuid: admin.uuid },
            data: {
                username,
                ...(newPassword ? { passwordHash: await this.hash(newPassword) } : {}),
            },
        });
        return { usernameChanged: username !== admin.username };
    }

    private get secret(): string {
        const secret = process.env.APP_SECRET;
        if (!secret) throw new Error('APP_SECRET is not set');
        return secret;
    }

    private async hash(password: string): Promise<string> {
        const hmac = createHmac('sha256', this.secret).update(password).digest('hex');
        const salt = randomBytes(16).toString('hex');
        return `${salt}:${(await scryptAsync(hmac, salt, 64)).toString('hex')}`;
    }

    private async verify(password: string, stored: string): Promise<boolean> {
        const [salt, hash] = stored.split(':');
        if (!salt || !hash) return false;
        const hmac = createHmac('sha256', this.secret).update(password).digest('hex');
        const calculated = Buffer.from((await scryptAsync(hmac, salt, 64)).toString('hex'));
        const expected = Buffer.from(hash);
        return calculated.length === expected.length && timingSafeEqual(calculated, expected);
    }
}
