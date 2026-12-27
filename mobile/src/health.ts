import type { Agenda } from './protocol';

export type HealthReport = {
  profile_id?: string;
  status: 'healthy' | 'degraded';
  server: string;
  scheduler: string;
  last_scan?: string | null;
  relay: string;
  database: string;
  sessions: string;
  model: string;
  active_turns: number;
  active_deliveries?: number;
  pending_notifications?: number | null;
  pending_after_failure?: number | null;
  paused_deliveries?: number | null;
};

function state(value?: string): string {
  return value ? value.replaceAll('_', ' ').replace(/^./, (s) => s.toUpperCase()) : 'Unknown';
}

export function healthRows(report: HealthReport): [string, string][] {
  const scan = report.last_scan ? new Date(report.last_scan) : undefined;
  return [
    ['Server', state(report.server)],
    ['Scheduler', state(report.scheduler)],
    ['Last scan', scan && Number.isFinite(scan.getTime()) ? scan.toLocaleString() : 'Unknown'],
    ['Relay', state(report.relay)],
    ['Model setup', state(report.model)],
    ['Home database', state(report.database)],
    ['Chat database', state(report.sessions)],
    ['Active turns', String(report.active_turns)],
    ['Active deliveries', String(report.active_deliveries ?? 'Unknown')],
    ['Pending', String(report.pending_notifications ?? 'Unknown')],
    ['After failure', String(report.pending_after_failure ?? 'Unknown')],
    ['Paused', String(report.paused_deliveries ?? 'Unknown')],
  ];
}

export function homeWarning(home: Agenda['home']): string {
  if (!home) return '';
  if ((home.service && home.service !== 'running') || home.scan_recent === false)
    return 'Check the Home scheduler. Reminders may be delayed.';
  if (home.paused_deliveries)
    return 'Delivery paused. Check the destination before retrying on the computer.';
  if (home.pending_after_failure)
    return 'Some notifications are waiting for another delivery attempt.';
  return '';
}

export function healthNote(report: HealthReport): string {
  const warning = homeWarning({
    scan_recent: report.scheduler === 'healthy',
    pending_after_failure: report.pending_after_failure ?? undefined,
    paused_deliveries: report.paused_deliveries ?? undefined,
  });
  if (warning) return warning;
  if (report.relay !== 'disabled' && report.relay !== 'online')
    return 'The mobile relay is unavailable. Check the connection on your computer.';
  if (report.model !== 'ready') return 'Check the default model on your computer.';
  if (report.status !== 'healthy') return 'Check database access on your computer.';
  return '';
}
