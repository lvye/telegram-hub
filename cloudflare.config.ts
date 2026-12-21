import { bindings, defineConfig, triggers } from 'cf/config';
import type { DeliveryJob } from './src/domain/delivery.ts';
import type { IngestionJob } from './src/domain/ingestion.ts';

const LOCAL_D1_DATABASE_ID = '00000000-0000-4000-8000-000000000001';

export default defineConfig(({ mode }) => {
	const configuredDatabaseId = process.env.CLOUDFLARE_D1_DATABASE_ID?.trim();
	const databaseId = configuredDatabaseId || (mode === 'development' ? LOCAL_D1_DATABASE_ID : undefined);

	return {
		worker: {
			name: 'telegram-hub',
			entrypoint: 'src/worker.ts',
			compatibilityDate: '2026-12-07',
			compatibilityFlags: ['nodejs_compat'],
			placement: {
				mode: 'smart',
			},
			observability: {
				enabled: true,
				// Structured application logs cover every meaningful event; per-invocation
				// log entries would mostly record idle cron minutes against the daily quota.
				logs: {
					enabled: true,
					invocationLogs: false,
					headSamplingRate: 1,
				},
				traces: {
					enabled: true,
					headSamplingRate: 0.1,
				},
			},
			// Cron only schedules bounded work; Queue consumers perform ingestion and delivery.
			triggers: [
				triggers.scheduled({
					schedule: '* * * * *',
				}),
				triggers.scheduled({
					schedule: '0 4 * * *',
				}),
				triggers.queue({
					name: 'telegram-delivery',
					maxBatchSize: 10,
					maxBatchTimeout: 1,
					maxRetries: 5,
					retryDelay: 30,
					deadLetterQueue: 'telegram-delivery-dlq',
					maxConcurrency: 1,
				}),
				triggers.queue({
					name: 'telegram-delivery-dlq',
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 3,
					maxConcurrency: 1,
				}),
				triggers.queue({
					name: 'source-ingestion',
					maxBatchSize: 1,
					maxBatchTimeout: 1,
					maxRetries: 5,
					retryDelay: 30,
					deadLetterQueue: 'source-ingestion-dlq',
					maxConcurrency: 5,
				}),
				triggers.queue({
					name: 'source-ingestion-dlq',
					maxBatchSize: 10,
					maxBatchTimeout: 5,
					maxRetries: 3,
					maxConcurrency: 1,
				}),
			],
			// SOCIALDATA_API_KEY is optional and only required by an active
			// socialdata.search connector. TWITTERAPI_IO_API_KEY is optional and only
			// required by an active twitterapi-io connector. X_API_BEARER_TOKEN is
			// optional and only required by an active x.user-timeline connector.
			// READINESS_TOKEN is optional; when set, GET /health/ready requires
			// an "Authorization: Bearer <token>" header.
			env: {
				TELEGRAM_BOT_TOKEN: bindings.secret(),
				IT_HOME_CHAT_ID: bindings.secret(),
				TWITTER_CHAT_ID: bindings.secret(),
				DB: bindings.d1({
					name: 'telegram-hub-prod',
					id: databaseId,
				}),
				TELEGRAM_DELIVERY_QUEUE: bindings.queue<DeliveryJob>({
					name: 'telegram-delivery',
				}),
				INGESTION_QUEUE: bindings.queue<IngestionJob>({
					name: 'source-ingestion',
				}),
				CF_VERSION_METADATA: bindings.versionMetadata(),
			},
		},
	};
});
