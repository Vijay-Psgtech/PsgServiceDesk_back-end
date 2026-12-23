require('dotenv').config();
const { z } = require('zod');

const optionalString = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const schema = z.object({
  PORT: z.coerce.number().default(4000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  JWT_SECRET: z.string()
    .min(32, 'JWT_SECRET must be at least 32 characters; generate a unique random secret')
    .refine(
      (secret) => !/change[-_ ]?this|replace[-_ ]?me|your[-_ ]secret|development[-_ ]secret|example[-_ ]secret/i.test(secret),
      'JWT_SECRET must not be a placeholder',
    )
    .refine(
      (secret) => new Set(secret).size >= 16,
      'JWT_SECRET must contain at least 16 distinct characters',
    ),
  JWT_EXPIRES_IN: z.string().default('7d'),
  SMTP_URL: optionalString,
  SMTP_FROM: z.string().trim().email().default('no-reply@service-desk.local'),
  AUTH_PUBLIC_URL: z.string().url().default('http://localhost:8081'),
  BACKUP_RESTORE_VERIFIED_AT: z.string().date().optional(),
  ATTACHMENT_RESTORE_VERIFIED_AT: z.string().date().optional(),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(10).max(1440).default(60),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  MONGODB_DB: z.string().min(1).default('service_desk'),
  TICKET_SLA_CHECK_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
  REQUESTER_REOPEN_WINDOW_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  TICKET_SLA_POLICIES: z.string().default('{}'),
  SLA_AT_RISK_THRESHOLD_PERCENT: z.coerce.number().int().min(1).max(99).default(80),
  INSTITUTIONS: z.string().default('[{"id":"default","name":"Default Institution"}]'),
  DEFAULT_INSTITUTION: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).default('default'),
  CORS_ORIGINS: z.string().default(''),
  SQLITE_SOURCE: z.string().default('./servicedesk.db'),
  UPLOAD_DIR: z.string().default('./uploads'),
  S3_BUCKET: optionalString,
  S3_REGION: z.string().trim().min(1).default('us-east-1'),
  S3_ENDPOINT: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
}).refine(
  (config) => Boolean(config.S3_ACCESS_KEY_ID) === Boolean(config.S3_SECRET_ACCESS_KEY),
  {
    path: ['S3_SECRET_ACCESS_KEY'],
    message: 'Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither',
  },
);

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const corsOrigins = parsed.data.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const slaPolicySchema = z.object({
  responseTargetHours: z.number().positive().max(8760).optional(),
  resolutionTargetHours: z.number().positive().max(8760).optional(),
}).refine((policy) => policy.responseTargetHours || policy.resolutionTargetHours, {
  message: 'Set at least one response or resolution target',
});
let ticketSlaPolicies;
try {
  ticketSlaPolicies = z.record(z.string().trim().min(1).max(80), slaPolicySchema)
    .parse(JSON.parse(parsed.data.TICKET_SLA_POLICIES));
} catch (error) {
  console.error('Invalid environment configuration:');
  console.error({ TICKET_SLA_POLICIES: [error instanceof Error ? error.message : 'Use a JSON object keyed by priority'] });
  process.exit(1);
}

const institutionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  name: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).default('UTC').refine((timezone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }, 'Must be a valid IANA time zone'),
});

let institutions;
try {
  institutions = z.array(institutionSchema).min(1).parse(JSON.parse(parsed.data.INSTITUTIONS));
} catch (error) {
  console.error('Invalid environment configuration:');
  console.error({
    INSTITUTIONS: [
      error instanceof Error
        ? `Use a JSON array of { "id": "slug", "name": "Institution name", "timezone": "Region/City" } entries (${error.message})`
        : 'Use a JSON array of institution entries',
    ],
  });
  process.exit(1);
}

if (new Set(institutions.map(({ id }) => id)).size !== institutions.length) {
  console.error('Invalid environment configuration:');
  console.error({ INSTITUTIONS: ['Institution IDs must be unique'] });
  process.exit(1);
}

if (!institutions.some(({ id }) => id === parsed.data.DEFAULT_INSTITUTION)) {
  console.error('Invalid environment configuration:');
  console.error({ DEFAULT_INSTITUTION: ['Must match an institution ID in INSTITUTIONS'] });
  process.exit(1);
}

if (
  institutions.some(
    ({ id }) =>
      id !== parsed.data.DEFAULT_INSTITUTION &&
      parsed.data.MONGODB_DB.length + id.length + 1 > 63,
  )
) {
  console.error('Invalid environment configuration:');
  console.error({ MONGODB_DB: ['Must leave room for institution-specific database names (63 characters maximum)'] });
  process.exit(1);
}

if (parsed.data.NODE_ENV === 'production' && corsOrigins.length === 0) {
  console.error('Invalid environment configuration:');
  console.error({ CORS_ORIGINS: ['Set a comma-separated list of HTTPS web origins in production'] });
  process.exit(1);
}

if (parsed.data.NODE_ENV === 'production') {
  if (!parsed.data.SMTP_URL) {
    console.error('Invalid environment configuration:');
    console.error({ SMTP_URL: ['Set SMTP_URL in production to enable password recovery'] });
    process.exit(1);
  }
  let authPublicUrl;
  try {
    authPublicUrl = new URL(parsed.data.AUTH_PUBLIC_URL);
  } catch {
    authPublicUrl = null;
  }
  if (!authPublicUrl || authPublicUrl.protocol !== 'https:') {
    console.error('Invalid environment configuration:');
    console.error({ AUTH_PUBLIC_URL: ['Must be an HTTPS origin in production'] });
    process.exit(1);
  }
  if (!corsOrigins.includes(authPublicUrl.origin)) {
    console.error('Invalid environment configuration:');
    console.error({ AUTH_PUBLIC_URL: ['Origin must also be listed in CORS_ORIGINS'] });
    process.exit(1);
  }
  const requiredPriorities = ['low', 'medium', 'high', 'critical'];
  const missingPolicies = requiredPriorities.filter((priority) => {
    const policy = ticketSlaPolicies[priority];
    return !policy?.responseTargetHours || !policy?.resolutionTargetHours;
  });
  if (missingPolicies.length) {
    console.error('Invalid environment configuration:');
    console.error({ TICKET_SLA_POLICIES: [`Set responseTargetHours and resolutionTargetHours for: ${missingPolicies.join(', ')}`] });
    process.exit(1);
  }
}

for (const origin of corsOrigins) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    console.error('Invalid environment configuration:');
    console.error({ CORS_ORIGINS: [`${origin} is not a valid origin`] });
    process.exit(1);
  }

  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash ||
    (parsed.data.NODE_ENV === 'production' && url.protocol !== 'https:')
  ) {
    console.error('Invalid environment configuration:');
    console.error({ CORS_ORIGINS: [`${origin} must be an origin${parsed.data.NODE_ENV === 'production' ? ' using HTTPS' : ''}`] });
    process.exit(1);
  }
}

module.exports = {
  ...parsed.data,
  institutions,
  corsOrigins: [...new Set(corsOrigins.map((origin) => new URL(origin).origin))],
  ticketSlaPolicies,
};
