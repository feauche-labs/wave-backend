/**
 * Wave: раздел панели, к которому относится запись журнала, — по адресу запроса. Нужен, чтобы в «Логах»
 * сразу было видно, где меняли (пользователи, ноды, вход…), и чтобы по разделу можно было отфильтровать.
 */
export const WAVE_AUDIT_SECTIONS = [
    { key: 'users', prefixes: ['/api/users', '/api/hwid', '/api/subscriptions'] },
    {
        key: 'nodes',
        prefixes: [
            '/api/nodes',
            '/api/node-plugins',
            '/api/node-integrations',
            '/api/node-ssh',
            '/api/wave/nodes',
            '/api/wave/scenarios',
        ],
    },
    { key: 'hosts', prefixes: ['/api/hosts'] },
    { key: 'profiles', prefixes: ['/api/config-profiles', '/api/snippets'] },
    { key: 'squads', prefixes: ['/api/internal-squads', '/api/external-squads'] },
    {
        key: 'subscription',
        prefixes: [
            '/api/subscription-settings',
            '/api/subscription-templates',
            '/api/subscription-page-configs',
            '/api/wave/subscription',
        ],
    },
    { key: 'auth', prefixes: ['/api/auth', '/api/passkeys', '/api/wave/admin'] },
    { key: 'tokens', prefixes: ['/api/tokens'] },
    { key: 'billing', prefixes: ['/api/infra-billing', '/api/wave/billing'] },
    { key: 'backups', prefixes: ['/api/wave/backups'] },
    { key: 'events', prefixes: ['/api/wave/incidents', '/api/wave/monitoring'] },
    {
        key: 'settings',
        prefixes: [
            '/api/wave/settings',
            '/api/wave/setup',
            '/api/remnawave-settings',
            '/api/wave/assistant',
        ],
    },
] as const;

export type TWaveAuditSection = (typeof WAVE_AUDIT_SECTIONS)[number]['key'] | 'other';

export function auditSectionOf(path: string): TWaveAuditSection {
    const found = WAVE_AUDIT_SECTIONS.find((section) =>
        section.prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
    );
    return found?.key ?? 'other';
}
