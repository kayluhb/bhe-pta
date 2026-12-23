/**
 * Secrets and optional bindings not declared for deploys in `cloudflare.config.ts`.
 * Merges with the generated `.cloudflare/types/index.d.ts` (`pnpm cf-typegen`) via interface merging.
 */
interface Env {
  CLOUDFLARE_ACCOUNT_ID: string;
  /** Bearer token for POST /api/refresh (not the admin session signing secret). */
  DATA_REFRESH_SECRET?: string;
  /** HMAC secret for time-limited public preview URLs (GET /api/reimbursement/file). */
  FILE_URL_SIGNING_SECRET?: string;
  GEMINI_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  MAILCHIMP_API_KEY?: string;
  NOTIFICATION_EMAIL: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  RESEND_API_KEY: string;
  SENTRY_DSN?: string;
  SESSION_SECRET: string;
  STAGE_BASIC_AUTH_PASSWORD?: string;
  STAGE_BASIC_AUTH_USER?: string;
  /** Optional comma-separated admin emails; when set, only these @bheeagles.com accounts may sign in. */
  ADMIN_EMAIL_ALLOWLIST?: string;
  TURNSTILE_SECRET_KEY: string;
}
