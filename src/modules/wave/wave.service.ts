import { readPackageJSON } from 'pkg-types';
import semver from 'semver';

import { Injectable, Logger } from '@nestjs/common';

import { TypedConfigService } from '@common/config/app-config';

import { REMNAWAVE_GITHUB_BACKEND, WAVE_GITHUB } from './wave.constants';

const CHECK_EVERY_MS = 60 * 60 * 1000;
const RETRY_AFTER_MS = 10 * 60 * 1000;

export interface WaveAbout {
    /** Версия Wave, которая сейчас работает. */
    version: string;
    /** Последний релиз Wave на GitHub; null — GitHub не ответил (или репозиторий закрыт, а ключа нет). */
    latest: string | null;
    updateAvailable: boolean;
    /** false — GitHub не ответил о выпусках Wave (закрытый репозиторий без WAVE_GITHUB_TOKEN или нет сети). */
    updatesEnabled: boolean;
    remnawave: {
        /** Версия Remnawave, из которой собрана эта Wave (номер в package.json). */
        base: string;
        /** Последний релиз Remnawave; null — GitHub не ответил. */
        latest: string | null;
    };
}

interface LatestReleases {
    wave: string | null;
    remnawave: string | null;
    checkedAt: number;
    ok: boolean;
}

@Injectable()
export class WaveService {
    private readonly logger = new Logger(WaveService.name);
    private latest: LatestReleases | null = null;
    private inFlight: Promise<LatestReleases> | null = null;
    private base: string | null = null;

    constructor(private readonly configService: TypedConfigService) {}

    public async getAbout(): Promise<WaveAbout> {
        const version = this.configService.getOrThrow('__RW_METADATA_VERSION');
        const token = this.configService.get('WAVE_GITHUB_TOKEN') || undefined;
        const [base, latest] = await Promise.all([this.getBase(), this.getLatest(token)]);

        return {
            version,
            latest: latest.wave,
            updateAvailable: isNewer(latest.wave, version),
            // Открытый репозиторий отвечает и без ключа; ключ нужен, только если репозиторий закрыт.
            updatesEnabled: latest.wave !== null,
            remnawave: { base, latest: latest.remnawave },
        };
    }

    private async getBase(): Promise<string> {
        this.base ??= (await readPackageJSON()).version ?? '—';
        return this.base;
    }

    /** GitHub спрашиваем не чаще раза в час (после сбоя — через 10 минут). */
    private getLatest(token: string | undefined): Promise<LatestReleases> {
        const cached = this.latest;
        if (
            cached &&
            Date.now() - cached.checkedAt < (cached.ok ? CHECK_EVERY_MS : RETRY_AFTER_MS)
        ) {
            return Promise.resolve(cached);
        }

        this.inFlight ??= this.fetchLatest(token)
            .then((latest) => {
                this.latest = latest;
                return latest;
            })
            .finally(() => {
                this.inFlight = null;
            });

        return this.inFlight;
    }

    private async fetchLatest(token: string | undefined): Promise<LatestReleases> {
        const [wave, remnawave] = await Promise.all([
            this.latestRelease(WAVE_GITHUB.backend, token),
            this.latestRelease(REMNAWAVE_GITHUB_BACKEND),
        ]);

        return {
            wave,
            remnawave,
            checkedAt: Date.now(),
            ok: wave !== null && remnawave !== null,
        };
    }

    private async latestRelease(repo: string, token?: string): Promise<string | null> {
        try {
            const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
                headers: {
                    accept: 'application/vnd.github+json',
                    'user-agent': 'wave-panel',
                    ...(token ? { authorization: `Bearer ${token}` } : {}),
                },
                signal: AbortSignal.timeout(10_000),
            });

            if (!response.ok) {
                this.logger.warn(`GitHub ${repo}: HTTP ${response.status}`);
                return null;
            }

            const body = (await response.json()) as { tag_name?: unknown };
            return typeof body.tag_name === 'string' ? body.tag_name.replace(/^v/, '') : null;
        } catch (error) {
            this.logger.warn(
                `GitHub ${repo}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
        }
    }
}

function isNewer(latest: string | null, current: string): boolean {
    return Boolean(
        latest && semver.valid(latest) && semver.valid(current) && semver.gt(latest, current),
    );
}
