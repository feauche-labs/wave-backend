/** Wave: общие типы мониторинга нод — снимок, события, шаги хронологии. */

export const WAVE_INCIDENT_KINDS = [
    'node_down',
    'node_blocked',
    'server_down',
    'cpu_high',
    'mem_high',
    'channel_high',
    'online_drop',
    'wave',
] as const;
export type TWaveIncidentKind = (typeof WAVE_INCIDENT_KINDS)[number];
export type TWaveResourceKind = 'channel_high' | 'cpu_high' | 'mem_high';
/** Доступность адреса (Check-Host): не открывается из России или порт не отвечает нигде. */
export type TWaveReachKind = 'node_blocked' | 'server_down';
export const WAVE_REACH_KINDS: readonly TWaveReachKind[] = ['node_blocked', 'server_down'];
/** Виды, которые собираются в волну по провайдеру или стране. */
export const WAVE_GROUP_KINDS: readonly TWaveIncidentKind[] = [
    'node_down',
    'node_blocked',
    'server_down',
];
export const WAVE_RESOURCE_KINDS: readonly TWaveResourceKind[] = [
    'cpu_high',
    'mem_high',
    'channel_high',
];

export type TWaveIncidentSeverity = 'crit' | 'warn';
export type TWaveIncidentStatus = 'open' | 'resolved';

export const WAVE_INCIDENT_SEVERITY: Record<TWaveIncidentKind, TWaveIncidentSeverity> = {
    node_down: 'crit',
    node_blocked: 'crit',
    server_down: 'crit',
    wave: 'crit',
    cpu_high: 'warn',
    mem_high: 'warn',
    channel_high: 'warn',
    online_drop: 'warn',
};

/** Нода в снимке монитора: из таблицы nodes и горячего кэша (Redis), который пишет проверка нод. */
export interface IWaveMonitorNode {
    address: string;
    countryCode: string;
    /** Байт в секунду по основному сетевому интерфейсу. */
    rxBps: null | number;
    txBps: null | number;
    cpus: null | number;
    isConnected: boolean;
    isDisabled: boolean;
    lastStatusMessage: null | string;
    load1: null | number;
    /** Нода на обслуживании — тревог нет. */
    maintenance: boolean;
    memTotal: null | number;
    memUsed: null | number;
    name: string;
    online: null | number;
    port: null | number;
    providerName: null | string;
    providerUuid: null | string;
    uuid: string;
}

/** Свои пороги ноды (карточка ноды): лимит канала и т. п. */
export interface IWaveNodeOverrides {
    channelMbps?: number;
    cpuLoadPerCore?: number;
    memPercent?: number;
}

/** Нода на обслуживании: с какого времени, до какого (null — до отмены) и кто поставил. */
export interface IWaveNodeMaintenance {
    by: null | string;
    since: string;
    until: null | string;
}

/** Обслуживание идёт сейчас: срок не прошёл или «до отмены». */
export const maintenanceActive = (entry: IWaveNodeMaintenance | undefined, now: number) =>
    !!entry && (entry.until === null || Date.parse(entry.until) > now);

export type TWaveTimelineTone = 'bad' | 'good' | 'info' | 'warn' | 'wave';

/**
 * Шаг «Что происходило». Текст собирает интерфейс (на языке панели) и Telegram — по коду шага и цифрам.
 */
export interface IWaveTimelineStep {
    at: string;
    by?: string;
    /** Цифры и подписи шага: причина, значение, порог, минуты, имя ноды… */
    data?: Record<string, null | number | string>;
    step: string;
    tone: TWaveTimelineTone;
}

/** Открытое событие — как его видит монитор. */
export interface IWaveOpenIncident {
    details: Record<string, unknown>;
    kind: TWaveIncidentKind;
    nodeUuid: null | string;
    openedAt: Date;
    severity?: TWaveIncidentSeverity;
    status: TWaveIncidentStatus;
    uuid: string;
    waveUuid: null | string;
}

export type TWaveMonitorAction =
    | {
          details: Record<string, unknown>;
          kind: TWaveIncidentKind;
          node: IWaveMonitorNode;
          openedAt: Date;
          /** Своя важность (иначе — по виду события). */
          severity?: TWaveIncidentSeverity;
          timeline: IWaveTimelineStep[];
          type: 'open';
          /** Падение онлайна уже проверено снаружи — второй раз не проверять. */
          verified?: boolean;
      }
    | {
          details?: Record<string, unknown>;
          incident: IWaveOpenIncident;
          /** Сам прошёл или закрыт по причине (нода отключена, удалена, ушла на обслуживание…). */
          reason: 'auto' | 'check_disabled' | 'deleted' | 'disabled' | 'maintenance' | 'node_down';
          step: IWaveTimelineStep;
          type: 'resolve';
      };
