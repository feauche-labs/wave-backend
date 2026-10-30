/**
 * Wave: язык панели для того, что сервер пишет сам (Telegram-уведомления и т. п.).
 * Значение хранится в wave_settings; каждый процесс держит его в памяти и сверяет раз в полминуты.
 */
export type WaveLanguage = 'en' | 'ru';

export const WAVE_LANGUAGES: readonly WaveLanguage[] = ['en', 'ru'];

let current: WaveLanguage = 'en';

export const waveLanguage = (): WaveLanguage => current;

export function setWaveLanguage(language: WaveLanguage): void {
    current = language;
}

/** Текст на языке панели: tl('Username', 'Пользователь'). */
export const tl = (en: string, ru: string): string => (current === 'ru' ? ru : en);
