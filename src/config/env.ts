import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(5000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  MONGODB_URI: z.string().min(1).optional(),
  CLIENT_URL: z.string().url().default('http://localhost:3000'),
  BETTER_AUTH_SECRET: z
    .string()
    .min(16, 'BETTER_AUTH_SECRET must be at least 16 characters')
    .default('medibridge-dev-secret-change-in-production'),
  BETTER_AUTH_URL: z.string().url().default('http://localhost:5000'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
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

export const isStripeConfigured = Boolean(
  env.STRIPE_SECRET_KEY &&
    !env.STRIPE_SECRET_KEY.includes('your_stripe_secret_key'),
);

export const isGeminiConfigured = Boolean(
  env.GEMINI_API_KEY &&
    !env.GEMINI_API_KEY.startsWith('your-'),
);

export const isImgbbConfigured = Boolean(
  env.IMGBB_API_KEY &&
    !env.IMGBB_API_KEY.startsWith('your-'),
);
