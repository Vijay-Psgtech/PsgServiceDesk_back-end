import "dotenv/config";
import { z } from "zod";

const jwtSecretSchema = z
  .string()
  .min(32, "must contain at least 32 characters")
  .refine((value) => new Set(value).size >= 16, {
    message: "must contain at least 16 distinct characters",
  })
  .refine((value) => !/(change|example|placeholder|replace|your)[-_ ]/i.test(value), {
    message: "must not be a placeholder value",
  });

const corsOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      (url.pathname === "/" || url.pathname === "") &&
      !url.search &&
      !url.hash
    );
  }, "must be an HTTP(S) origin without a path, credentials, query, or fragment");

const corsOriginsSchema = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  )
  .pipe(z.array(corsOriginSchema))
  .transform((origins) => [...new Set(origins.map((origin) => new URL(origin).origin))]);

const trustProxySchema = z.preprocess(
  (value) => {
    if (value === undefined || value === "") return false;
    if (value === "true") return true;
    if (value === "false") return false;
    if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
    return value;
  },
  z.union([z.boolean(), z.number().int().min(0).max(10)]),
);

const booleanEnvSchema = z.preprocess(
  (value) => {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  },
  z.boolean(),
);

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    MONGODB_URI: z
      .string()
      .regex(/^mongodb(?:\+srv)?:\/\/\S+$/, "must be a valid MongoDB connection URI"),
    MONGODB_DB: z.string().trim().min(1).max(63).default("service_desk"),
    DEFAULT_INSTITUTION: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .default("institution-1"),
    JWT_ACCESS_SECRET: jwtSecretSchema,
    JWT_REFRESH_SECRET: jwtSecretSchema,
    JWT_ACCESS_TTL: z
      .string()
      .regex(/^\d{1,6}[smhd]$/i, "must be a duration such as 15m or 1h")
      .refine((value) => {
        const match = /^(\d{1,6})([smhd])$/i.exec(value);
        if (!match) return false;
        const factors: Record<string, number> = {
          s: 1000,
          m: 60_000,
          h: 3_600_000,
          d: 86_400_000,
        };
        return Number(match[1]) * factors[match[2].toLowerCase()] <= 3_600_000;
      }, "must be no longer than 1h")
      .default("15m"),
    JWT_REFRESH_TTL: z
      .string()
      .regex(/^\d{1,6}[smhd]$/i, "must be a duration such as 30d")
      .default("30d"),
    SMTP_URL: z
      .string()
      .trim()
      .default("")
      .refine((value) => value === "" || /^smtps?:\/\//i.test(value), {
        message: "must be an smtp:// or smtps:// URL",
      }),
    SMTP_FROM: z.string().trim().email().default("no-reply@service-desk.local"),
    AUTH_PUBLIC_URL: z
      .string()
      .url()
      .refine((value) => ["http:", "https:"].includes(new URL(value).protocol), {
        message: "must use HTTP or HTTPS",
      })
      .default("http://localhost:8082"),
    CORS_ORIGINS: corsOriginsSchema,
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(86400000).default(900000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100000).default(100),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(86400000).default(900000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(10),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    JSON_BODY_LIMIT: z
      .string()
      .regex(/^[1-9]\d*(?:b|kb|mb|gb)$/i, "must be a size such as 1mb")
      .default("1mb"),
    TRUST_PROXY: trustProxySchema,
    DB_CONNECT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    DB_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(100).max(60000).default(500),
    DB_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(100).max(120000).default(10000),
    DB_SERVER_SELECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(120000).default(5000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(10000),
    RUN_JOBS_IN_API: booleanEnvSchema.default(false),
    SLA_SWEEP_INTERVAL_MS: z.coerce.number().int().min(10000).max(3600000).default(60000),
    SLA_AT_RISK_THRESHOLD_PERCENT: z.coerce.number().int().min(1).max(99).default(80),
    JOB_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
    TICKET_AUTO_CLOSE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  })
  .superRefine((config, context) => {
    if (config.JWT_ACCESS_SECRET === config.JWT_REFRESH_SECRET) {
      context.addIssue({
        code: "custom",
        message: "JWT access and refresh secrets must be different",
        path: ["JWT_REFRESH_SECRET"],
      });
    }

    if (config.NODE_ENV === "production") {
      if (config.CORS_ORIGINS.length === 0) {
        context.addIssue({
          code: "custom",
          message: "at least one HTTPS origin is required in production",
          path: ["CORS_ORIGINS"],
        });
      }
      if (config.CORS_ORIGINS.some((origin) => !origin.startsWith("https://"))) {
        context.addIssue({
          code: "custom",
          message: "all production origins must use HTTPS",
          path: ["CORS_ORIGINS"],
        });
      }
      if (!config.SMTP_URL) {
        context.addIssue({
          code: "custom",
          message: "SMTP_URL is required in production for account recovery and verification",
          path: ["SMTP_URL"],
        });
      }
      if (!config.AUTH_PUBLIC_URL.startsWith("https://")) {
        context.addIssue({
          code: "custom",
          message: "AUTH_PUBLIC_URL must use HTTPS in production",
          path: ["AUTH_PUBLIC_URL"],
        });
      }
    }

    if (config.DB_RETRY_MAX_DELAY_MS < config.DB_RETRY_BASE_DELAY_MS) {
      context.addIssue({
        code: "custom",
        message: "must be greater than or equal to DB_RETRY_BASE_DELAY_MS",
        path: ["DB_RETRY_MAX_DELAY_MS"],
      });
    }
  });

export type ApiConfig = z.infer<typeof envSchema>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "configuration"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid API environment configuration:\n${details}`);
  }
  return parsed.data;
}

export const config = loadConfig();
