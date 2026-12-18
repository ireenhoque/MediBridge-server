import 'dotenv/config';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';

const REQUIRED_TEST_DB = 'medibridge_test';

function getSafeTestUri(): string {
  const uri = process.env.MONGODB_TEST_URI;
  if (!uri) {
    throw new Error('MONGODB_TEST_URI is not set. Refusing to run tests without an isolated test database.');
  }

  const parsed = new URL(uri);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== REQUIRED_TEST_DB) {
    throw new Error(
      `Refusing to run tests: MONGODB_TEST_URI must target "${REQUIRED_TEST_DB}", got "${dbName || '(none)'}".`,
    );
  }

  return uri;
}

describe('Stage 15 — Admin seed safety', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    if (db.databaseName !== REQUIRED_TEST_DB) {
      throw new Error(
        `Safety check failed: connected database "${db.databaseName}" is not "${REQUIRED_TEST_DB}".`,
      );
    }

    for (const collectionName of ['user', 'session', 'account', 'verification']) {
      await db.collection(collectionName).deleteMany({});
    }

    auth = createAuth(conn.db, conn.client);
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
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
    }
    await closeDatabase().catch(() => undefined);
  });

  const signUp = async (name: string, email: string, password: string, role: string) => {
    const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, password, role }),
    });
    expect(res.status).toBe(200);
  };

  const signIn = (email: string, password: string) =>
    fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });

  it('bootstraps a new admin and preserves an existing admin without resetting credentials', async () => {
    const email = 'seed_bootstrap@medibridge.demo';
    const password = 'BootstrapPass1';

    const first = await seedAdmin({
      name: 'Seed Bootstrap Admin',
      email,
      password,
      auth,
      db,
    });
    expect(first.status).toBe('created');

    const created = await db.collection('user').findOne({ email });
    expect(created?.role).toBe('admin');
    expect(created?.emailVerified).toBe(true);

    const second = await seedAdmin({
      name: 'Changed Admin Name',
      email,
      password: 'DifferentPass1',
      auth,
      db,
    });
    expect(second.status).toBe('already_exists');

    const after = await db.collection('user').findOne({ email });
    expect(after?.role).toBe('admin');
    expect(after?.name).toBe('Seed Bootstrap Admin');

    // Original credentials still work; the rerun's password was not applied.
    expect((await signIn(email, password)).status).toBe(200);
    expect((await signIn(email, 'DifferentPass1')).ok).toBe(false);
  });

  it('refuses to promote an existing patient account and leaves it unchanged', async () => {
    const email = 'seed_patient@medibridge.demo';
    const password = 'PatientSeedPass1';
    await signUp('Seed Patient', email, password, 'patient');

    const before = await db.collection('user').findOne({ email });
    expect(before?.role).toBe('patient');

    await expect(
      seedAdmin({
        name: 'Escalated Patient',
        email,
        password: 'AdminSeedPass1',
        auth,
        db,
      }),
    ).rejects.toThrow(/Refusing to promote existing non-admin account/);

    const after = await db.collection('user').findOne({ email });
    expect(after?.role).toBe('patient');
    expect(after?.name).toBe('Seed Patient');
    expect(after?.verificationStatus).toBe(before?.verificationStatus);
    expect(after?.emailVerified).toBe(before?.emailVerified);

    // Existing patient credentials remain intact.
    expect((await signIn(email, password)).status).toBe(200);
    expect((await signIn(email, 'AdminSeedPass1')).ok).toBe(false);
  });

  it('refuses to promote an existing operator account and leaves it unchanged', async () => {
    const email = 'seed_operator@medibridge.demo';
    const password = 'OperatorSeedPass1';
    await signUp('Seed Operator', email, password, 'operator');

    const before = await db.collection('user').findOne({ email });
    expect(before?.role).toBe('operator');
    expect(before?.verificationStatus).toBe('pending');

    await expect(
      seedAdmin({
        name: 'Escalated Operator',
        email,
        password: 'AdminSeedPass1',
        auth,
        db,
      }),
    ).rejects.toThrow(/Refusing to promote existing non-admin account/);

    const after = await db.collection('user').findOne({ email });
    expect(after?.role).toBe('operator');
    expect(after?.verificationStatus).toBe('pending');
    expect(after?.name).toBe('Seed Operator');
    expect(after?.emailVerified).toBe(before?.emailVerified);

    // Existing operator credentials remain intact.
    expect((await signIn(email, password)).status).toBe(200);
    expect((await signIn(email, 'AdminSeedPass1')).ok).toBe(false);
  });
});
