import {bindings, defineConfig, triggers} from 'cf/config';

const STAGE_MODE = 'stage';
const DEVELOPMENT_MODE = 'development';

const COMPATIBILITY_DATE = '2025-04-04';
const DAILY_REFRESH_CRON = '0 2 * * *';

/** The `*:migrate` scripts in `package.json` repeat the `reimbursementDb` ids. Change them together. */
type Resources = {
  workerName: string;
  newslettersKvId: string;
  ptaNewslettersKvId: string;
  calendarKvId: string;
  reimbursementDb: {id: string; name: string};
  uploadsBucket: string;
  archiveBucket: string;
  receiptConversionQueue: string;
};

const production: Resources = {
  workerName: 'bhe-pta',
  newslettersKvId: '4c77b6f69f774a458fa7e1c312f9115d',
  ptaNewslettersKvId: '2c28fd7859d24acfacbda32a83f27015',
  calendarKvId: '197ef44ed4744f0fb77d5df135137706',
  reimbursementDb: {id: 'dbba0b11-db79-48f9-b2d9-b4f638f04cf1', name: 'pta-reimbursement-db'},
  uploadsBucket: 'pta-reimbursement-uploads',
  archiveBucket: 'pta-archive',
  receiptConversionQueue: 'bhe-pta-receipt-conversion',
};

const stage: Resources = {
  workerName: 'bhe-pta-stage',
  newslettersKvId: '6e65ada71bf240b79008bc3f00b27178',
  ptaNewslettersKvId: '3a3798577f1541128a73d2cf3a6e7f68',
  calendarKvId: 'c17a077851064270b6a627d5f1966252',
  reimbursementDb: {
    id: '060bf392-6c88-4d79-ba1a-94002ecffbc3',
    name: 'pta-reimbursement-db-stage',
  },
  uploadsBucket: 'pta-reimbursement-uploads-stage',
  archiveBucket: 'pta-archive-stage',
  receiptConversionQueue: 'bhe-pta-receipt-conversion-stage',
};

/**
 * `cf dev` (vite-plugin 2) passes a `.dev.vars` value only when its key is declared as a secret.
 * Declare the keys from `app/env.d.ts` in development mode only: a secret declared for a deploy
 * becomes required, and deployed Workers keep the secrets set with `cf workers secrets update`.
 * `pnpm preview` builds in production mode, so it gets no `.dev.vars` value.
 */
const localDevSecrets = {
  ADMIN_EMAIL_ALLOWLIST: bindings.secret(),
  CLOUDFLARE_ACCOUNT_ID: bindings.secret(),
  DATA_REFRESH_SECRET: bindings.secret(),
  FILE_URL_SIGNING_SECRET: bindings.secret(),
  GEMINI_API_KEY: bindings.secret(),
  GOOGLE_CLIENT_ID: bindings.secret(),
  GOOGLE_CLIENT_SECRET: bindings.secret(),
  MAILCHIMP_API_KEY: bindings.secret(),
  NOTIFICATION_EMAIL: bindings.secret(),
  R2_ACCESS_KEY_ID: bindings.secret(),
  R2_SECRET_ACCESS_KEY: bindings.secret(),
  RESEND_API_KEY: bindings.secret(),
  SENTRY_DSN: bindings.secret(),
  SESSION_SECRET: bindings.secret(),
  STAGE_BASIC_AUTH_PASSWORD: bindings.secret(),
  STAGE_BASIC_AUTH_USER: bindings.secret(),
  TURNSTILE_SECRET_KEY: bindings.secret(),
};

/** Production is the default mode. `cf --mode stage` selects the stage Worker and its resources. */
export default defineConfig(({mode}) => {
  const {
    workerName,
    newslettersKvId,
    ptaNewslettersKvId,
    calendarKvId,
    reimbursementDb,
    uploadsBucket,
    archiveBucket,
    receiptConversionQueue,
  } = mode === STAGE_MODE ? stage : production;

  return {
    worker: {
      name: workerName,
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: ['nodejs_compat'],
      entrypoint: './workers/app.ts',
      triggers: [
        triggers.scheduled({schedule: DAILY_REFRESH_CRON}),
        triggers.queue({
          name: receiptConversionQueue,
          maxBatchSize: 5,
          maxBatchTimeout: 10,
          maxConcurrency: 3,
          maxRetries: 3,
        }),
      ],
      env: {
        BHE_NEWSLETTERS: bindings.kv({id: newslettersKvId}),
        BHE_PTA_NEWSLETTERS: bindings.kv({id: ptaNewslettersKvId}),
        BHE_CALENDAR: bindings.kv({id: calendarKvId}),
        REIMBURSEMENT_DB: bindings.d1(reimbursementDb),
        R2_BUCKET: bindings.r2({name: uploadsBucket}),
        R2_ARCHIVE: bindings.r2({name: archiveBucket}),
        AI: bindings.ai(),
        RECEIPT_CONVERSION_QUEUE: bindings.queue({name: receiptConversionQueue}),
        ...(mode === DEVELOPMENT_MODE ? localDevSecrets : {}),
      },
    },
  };
});
