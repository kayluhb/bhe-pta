import {bindings, defineConfig, triggers} from 'cf/config';

/**
 * Wrangler environments are selected through ctx.mode and the cf --mode flag.
 * @see https://developers.cloudflare.com/workers/wrangler/environments/
 */

/**
 * Secrets the app reads (see app/env.d.ts). `cf dev` only passes `.dev.vars` values for
 * declared secrets, so declare them in development mode. They are not declared for deploys:
 * there, a declared secret becomes required, and some of these are optional or stage-only.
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

export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case 'stage': {
      return {
        worker: {
          name: 'bhe-pta-stage',
          compatibilityDate: '2025-04-04',
          compatibilityFlags: ['nodejs_compat'],
          entrypoint: './workers/app.ts',
          triggers: [
            triggers.scheduled({
              schedule: '0 2 * * *',
            }),
            triggers.queue({
              maxBatchSize: 5,
              maxBatchTimeout: 10,
              maxConcurrency: 3,
              maxRetries: 3,
              name: 'bhe-pta-receipt-conversion-stage',
            }),
          ],
          env: {
            REIMBURSEMENT_DB: bindings.d1({
              name: 'pta-reimbursement-db-stage',
              id: '060bf392-6c88-4d79-ba1a-94002ecffbc3',
            }),
            BHE_NEWSLETTERS: bindings.kv({
              id: '6e65ada71bf240b79008bc3f00b27178',
            }),
            BHE_PTA_NEWSLETTERS: bindings.kv({
              id: '3a3798577f1541128a73d2cf3a6e7f68',
            }),
            BHE_CALENDAR: bindings.kv({
              id: 'c17a077851064270b6a627d5f1966252',
            }),
            R2_BUCKET: bindings.r2({
              name: 'pta-reimbursement-uploads-stage',
            }),
            R2_ARCHIVE: bindings.r2({
              name: 'pta-archive-stage',
            }),
            RECEIPT_CONVERSION_QUEUE: bindings.queue({
              name: 'bhe-pta-receipt-conversion-stage',
            }),
            AI: bindings.ai({}),
          },
        },
      };
    }
    default: {
      return {
        worker: {
          name: 'bhe-pta',
          compatibilityDate: '2025-04-04',
          compatibilityFlags: ['nodejs_compat'],
          entrypoint: './workers/app.ts',
          triggers: [
            triggers.scheduled({
              schedule: '0 2 * * *',
            }),
            triggers.queue({
              maxBatchSize: 5,
              maxBatchTimeout: 10,
              maxConcurrency: 3,
              maxRetries: 3,
              name: 'bhe-pta-receipt-conversion',
            }),
          ],
          env: {
            REIMBURSEMENT_DB: bindings.d1({
              name: 'pta-reimbursement-db',
              id: 'dbba0b11-db79-48f9-b2d9-b4f638f04cf1',
            }),
            BHE_NEWSLETTERS: bindings.kv({
              id: '4c77b6f69f774a458fa7e1c312f9115d',
            }),
            BHE_PTA_NEWSLETTERS: bindings.kv({
              id: '2c28fd7859d24acfacbda32a83f27015',
            }),
            BHE_CALENDAR: bindings.kv({
              id: '197ef44ed4744f0fb77d5df135137706',
            }),
            R2_BUCKET: bindings.r2({
              name: 'pta-reimbursement-uploads',
            }),
            R2_ARCHIVE: bindings.r2({
              name: 'pta-archive',
            }),
            RECEIPT_CONVERSION_QUEUE: bindings.queue({
              name: 'bhe-pta-receipt-conversion',
            }),
            AI: bindings.ai({}),
            ...(ctx.mode === 'development' ? localDevSecrets : {}),
          },
        },
      };
    }
  }
});
