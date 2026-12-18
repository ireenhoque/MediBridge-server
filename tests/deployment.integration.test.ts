import 'dotenv/config';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { env, envSchema } from '../src/config/env.js';
import {
  createVercelHandler,
  isVercelAppInitialized,
  resetVercelAppCacheForTests,
} from '../src/vercel.js';

const REQUIRED_TEST_DB = 'medibridge_test';

function getSafeTestUri(): string {
  const uri = process.env.MONGODB_TEST_URI;
  if (!uri) throw new Error('MONGODB_TEST_URI is not set.');
  const parsed = new URL(uri);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== REQUIRED_TEST_DB) {
    throw new Error(`Refusing to run tests: expected "${REQUIRED_TEST_DB}", got "${dbName}".`);
  }
  return uri;
}

const validProductionEnv = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/medibridge_app?retryWrites=true&w=majority',
  CLIENT_URL: 'https://medibridge.example.com/',
  BETTER_AUTH_URL: 'https://medibridge-api.example.com/',
  BETTER_AUTH_SECRET: 'prod-secret-that-is-longer-than-thirty-two-characters',
  STRIPE_SECRET_KEY: 'sk_test_example_key_for_validation',
  STRIPE_WEBHOOK_SECRET: 'whsec_example_secret_for_validation',
};

describe('Stage 13.8 — Deployment readiness', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;
    const auth = createAuth(conn.db, conn.client);
    const app = createApp(auth, conn.db);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server?.address();
        if (address && typeof address === 'object') {
          baseUrl = `http://127.0.0.1:${address.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    resetVercelAppCacheForTests();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('validates production environment without silently using dev defaults', () => {
    const missingProd = envSchema.safeParse({ NODE_ENV: 'production' });
    expect(missingProd.success).toBe(false);
    if (!missingProd.success) {
      const fields = missingProd.error.flatten().fieldErrors;
      expect(fields.MONGODB_URI).toBeTruthy();
      expect(fields.BETTER_AUTH_SECRET).toBeTruthy();
      expect(fields.CLIENT_URL).toBeTruthy();
      expect(fields.BETTER_AUTH_URL).toBeTruthy();
      expect(fields.STRIPE_SECRET_KEY).toBeTruthy();
      expect(fields.STRIPE_WEBHOOK_SECRET).toBeTruthy();
    }

    const placeholderStripe = envSchema.safeParse({
      ...validProductionEnv,
      STRIPE_SECRET_KEY: 'sk_test_your_stripe_secret_key',
      STRIPE_WEBHOOK_SECRET: 'whsec_your_stripe_webhook_secret',
    });
    expect(placeholderStripe.success).toBe(false);
    if (!placeholderStripe.success) {
      const fields = placeholderStripe.error.flatten().fieldErrors;
      expect(fields.STRIPE_SECRET_KEY).toBeTruthy();
      expect(fields.STRIPE_WEBHOOK_SECRET).toBeTruthy();
    }

    const missingWebhookSecret = envSchema.safeParse({
      ...validProductionEnv,
      STRIPE_WEBHOOK_SECRET: undefined,
    });
    expect(missingWebhookSecret.success).toBe(false);
    if (!missingWebhookSecret.success) {
      const fields = missingWebhookSecret.error.flatten().fieldErrors;
      expect(fields.STRIPE_WEBHOOK_SECRET).toBeTruthy();
      expect(fields.STRIPE_SECRET_KEY).toBeUndefined();
    }

    const paymentsDisabled = envSchema.safeParse({
      ...validProductionEnv,
      PAYMENTS_ENABLED: 'false',
      STRIPE_SECRET_KEY: undefined,
      STRIPE_WEBHOOK_SECRET: undefined,
    });
    expect(paymentsDisabled.success).toBe(true);
    if (paymentsDisabled.success) {
      expect(paymentsDisabled.data.PAYMENTS_ENABLED).toBe('false');
    }

    const devDefaults = envSchema.safeParse({ BETTER_AUTH_SECRET: 'dev-secret-short', CLIENT_URL: 'http://localhost:3000', BETTER_AUTH_URL: 'http://localhost:5000' });
    expect(devDefaults.success).toBe(true);

    const insecure = envSchema.safeParse({
      ...validProductionEnv,
      CLIENT_URL: 'http://medibridge.example.com',
      BETTER_AUTH_URL: 'http://medibridge-api.example.com',
    });
    expect(insecure.success).toBe(false);

    const valid = envSchema.safeParse(validProductionEnv);
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.CLIENT_URL).toBe('https://medibridge.example.com');
      expect(valid.data.BETTER_AUTH_URL).toBe('https://medibridge-api.example.com');
    }
  });

  it('deduplicates concurrent database connection attempts and reuses the connection', async () => {
    const [a, b] = await Promise.all([connectDatabase(), connectDatabase()]);
    const c = await connectDatabase();
    expect(a.client).toBe(b.client);
    expect(a.client).toBe(c.client);
    expect(a.db).toBe(b.db);
    expect(b.db).toBe(c.db);
  });

  it('exposes a lightweight health endpoint without sensitive configuration', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      service: string;
      status: string;
      environment: string;
      checks: { database: string };
      timestamp: string;
    };
    expect(json.success).toBe(true);
    expect(json.service).toBe('medibridge-server');
    expect(json.status).toBe('ok');
    expect(json.checks.database).toBe('connected');
    expect(typeof json.timestamp).toBe('string');

    const raw = JSON.stringify(json);
    for (const secret of [env.MONGODB_URI, env.BETTER_AUTH_SECRET, env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET, env.GOOGLE_CLIENT_SECRET, env.GEMINI_API_KEY, env.IMGBB_API_KEY]) {
      if (secret) expect(raw).not.toContain(secret);
    }
    expect(raw.toLowerCase()).not.toContain('mongodb+srv://');
    expect(raw.toLowerCase()).not.toContain('stack');
  });

  it('allows only the explicitly configured frontend origin with credentials', async () => {
    const allowed = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: env.CLIENT_URL },
    });
    expect(allowed.headers.get('access-control-allow-origin')).toBe(env.CLIENT_URL);
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');

    const blocked = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps the Stripe webhook route wired before JSON parsing', async () => {
    const res = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'evt_missing_signature', type: 'checkout.session.expired' }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message: string };
    expect(json.message).toContain('signature');
  });

  it('keeps Vercel entrypoint lazy and usable as a serverless handler', async () => {
    expect(isVercelAppInitialized()).toBe(false);
    const handler = createVercelHandler();
    expect(typeof handler).toBe('function');
    expect(isVercelAppInitialized()).toBe(false);

    const auth = createAuth(db, (await connectDatabase()).client);
    const testApp = createApp(auth, db);
    const injected = createVercelHandler({ getApp: async () => testApp });
    const wrappedServer = createServer(injected);
    const testServerUrl = await new Promise<string>((resolve) => {
      wrappedServer.listen(0, '127.0.0.1', () => {
        const address = wrappedServer.address();
        if (address && typeof address === 'object') {
          resolve(`http://127.0.0.1:${address.port}`);
        }
      });
    });

    try {
      const res = await fetch(`${testServerUrl}/api/health`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { success: boolean }).success).toBe(true);
    } finally {
      await new Promise<void>((resolve) => wrappedServer.close(() => resolve()));
    }

    const failing = createVercelHandler({
      getApp: async () => {
        throw new Error('Simulated database initialization failure.');
      },
    });
    const errorServer = createServer(failing);
    const errorUrl = await new Promise<string>((resolve) => {
      errorServer.listen(0, '127.0.0.1', () => {
        const address = errorServer.address();
        if (address && typeof address === 'object') resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    try {
      const res = await fetch(`${errorUrl}/api/health`);
      expect(res.status).toBe(503);
      const raw = await res.text();
      expect(raw).toContain('Service temporarily unavailable');
      expect(raw).not.toContain('Simulated database initialization failure');
    } finally {
      await new Promise<void>((resolve) => errorServer.close(() => resolve()));
    }
  });

  it('reports degraded health when the database is disconnected', async () => {
    await closeDatabase();
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(503);
    const json = (await res.json()) as {
      success: boolean;
      status: string;
      checks: { database: string };
    };
    expect(json.success).toBe(false);
    expect(json.status).toBe('degraded');
    expect(json.checks.database).toBe('disconnected');
  });
});
