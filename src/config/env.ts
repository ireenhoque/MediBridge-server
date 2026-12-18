import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const DEV_BETTER_AUTH_SECRET = 'medibridge-dev-secret-change-in-production';

function isPlaceholderStripeSecretKey(value?: string): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed.includes('<') ||
    trimmed.startsWith('your') ||
    trimmed.includes('your_stripe_secret_key')
  );
}

function isPlaceholderStripeWebhookSecret(value?: string): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed.includes('<') ||
    trimmed.startsWith('your') ||
    trimmed.includes('your_stripe_webhook_secret')
  );
}

const normalizedUrl = z
  .string()
  .trim()
  .url()
  .transform((value) => value.replace(/\/+$/, ''));

export const envSchema = z
  .object({
    PORT: z.coerce.number().int().positive().default(5000),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    MONGODB_URI: z.string().min(1).optional(),
    CLIENT_URL: normalizedUrl.default('http://localhost:3000'),
    BETTER_AUTH_SECRET: z
      .string()
      .min(16, 'BETTER_AUTH_SECRET must be at least 16 characters')
      .default(DEV_BETTER_AUTH_SECRET),
    BETTER_AUTH_URL: normalizedUrl.default('http://localhost:5000'),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    PAYMENTS_ENABLED: z.enum(['true', 'false']).default('true'),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    STRIPE_CURRENCY: z
      .string()
      .trim()
      .length(3, 'STRIPE_CURRENCY must be a 3-letter ISO currency code')
      .transform((v) => v.toLowerCase())
      .default('bdt'),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
    IMGBB_API_KEY: z.string().optional(),
    ADMIN_NAME: z.string().min(1).default('MediBridge Admin'),
    ADMIN_EMAIL: z.string().email().optional(),
    ADMIN_PASSWORD: z.string().min(6).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== 'production') return;

    const issue = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };

    if (!data.MONGODB_URI || data.MONGODB_URI.includes('<')) {
      issue('MONGODB_URI', 'MONGODB_URI must be configured for production.');
    } else if (
      !data.MONGODB_URI.startsWith('mongodb://') &&
      !data.MONGODB_URI.startsWith('mongodb+srv://')
    ) {
      issue('MONGODB_URI', 'MONGODB_URI must be a valid MongoDB connection string.');
    }

    if (
      data.BETTER_AUTH_SECRET === DEV_BETTER_AUTH_SECRET ||
      data.BETTER_AUTH_SECRET.startsWith('replace-with') ||
      data.BETTER_AUTH_SECRET.length < 32
    ) {
      issue(
        'BETTER_AUTH_SECRET',
        'BETTER_AUTH_SECRET must be a unique secret of at least 32 characters in production.',
      );
    }

    if (new URL(data.CLIENT_URL).protocol !== 'https:') {
      issue('CLIENT_URL', 'CLIENT_URL must use HTTPS in production.');
    }

    if (new URL(data.BETTER_AUTH_URL).protocol !== 'https:') {
      issue('BETTER_AUTH_URL', 'BETTER_AUTH_URL must use HTTPS in production.');
    }

    if (data.PAYMENTS_ENABLED === 'true') {
      if (isPlaceholderStripeSecretKey(data.STRIPE_SECRET_KEY)) {
        issue(
          'STRIPE_SECRET_KEY',
          'STRIPE_SECRET_KEY must be configured when payments are enabled in production.',
        );
      }
      if (isPlaceholderStripeWebhookSecret(data.STRIPE_WEBHOOK_SECRET)) {
        issue(
          'STRIPE_WEBHOOK_SECRET',
          'STRIPE_WEBHOOK_SECRET must be configured when payments are enabled in production.',
        );
      }
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

export const isGoogleOAuthConfigured = Boolean(
  env.GOOGLE_CLIENT_ID &&
    env.GOOGLE_CLIENT_SECRET &&
    !env.GOOGLE_CLIENT_ID.startsWith('your-') &&
    !env.GOOGLE_CLIENT_SECRET.startsWith('your-'),
);

export const isPaymentsEnabled = env.PAYMENTS_ENABLED === 'true';

export const isStripeConfigured = Boolean(
  isPaymentsEnabled && !isPlaceholderStripeSecretKey(env.STRIPE_SECRET_KEY),
);

export const isGeminiConfigured = Boolean(
  env.GEMINI_API_KEY &&
    !env.GEMINI_API_KEY.startsWith('your-'),
);

export const isImgbbConfigured = Boolean(
  env.IMGBB_API_KEY &&
    !env.IMGBB_API_KEY.startsWith('your-'),
);
