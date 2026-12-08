export const UPDATE_CRON = '* * * * *';
export const CLEANUP_CRON = '0 4 * * *';

export type ScheduledTask = 'cleanup' | 'update';
export type SourceMaintenanceStage = 'readiness' | 'source_recovery' | 'source_sync';

const MINUTE_MS = 60_000;

export function scheduledTaskFor(cron: string): ScheduledTask {
	if (cron === UPDATE_CRON) return 'update';
	if (cron === CLEANUP_CRON) return 'cleanup';
	throw new Error(`Unsupported cron trigger: ${cron}`);
}

export function sourceMaintenanceStagesFor(scheduledTime: number): SourceMaintenanceStage[] {
	const offset = ((Math.floor(scheduledTime / MINUTE_MS) % 15) + 15) % 15;
	if (offset === 1) return ['source_sync'];
	if (offset === 6) return ['source_recovery'];
	if (offset === 11) return ['readiness'];
	return [];
}

export function shouldSweepDeliveries(scheduledTime: number): boolean {
	return ((Math.floor(scheduledTime / MINUTE_MS) % 5) + 5) % 5 === 0;
}
