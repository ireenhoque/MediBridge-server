import 'dotenv/config';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { resetAdminPassword } from '../src/scripts/resetAdminPassword.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';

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

function extractCookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

describe('Admin Password Recovery (Controlled Reset)', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  const adminEmail = 'admin_reset_test@medibridge.demo';
  const oldPassword = 'OldAdminPassword1';
  const newPassword = 'NewAdminPassword2';
  const patientEmail = 'patient_reset_test@medibridge.demo';

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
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

    await seedAdmin({
      name: 'Reset Test Admin',
      email: adminEmail,
      password: oldPassword,
      auth,
      db,
    });

    await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Non Admin Patient',
        email: patientEmail,
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Rejects reset when account does not exist', async () => {
    await expect(
      resetAdminPassword({
        email: 'missing_admin@medibridge.demo',
        newPassword,
        auth,
        db,
      }),
    ).rejects.toThrow('Admin account not found');
  });

  it('Rejects reset for non-admin accounts', async () => {
    await expect(
      resetAdminPassword({
        email: patientEmail,
        newPassword,
        auth,
        db,
      }),
    ).rejects.toThrow('does not have the admin role');
  });

  it('Enforces Better Auth password strength rules', async () => {
    await expect(
      resetAdminPassword({
        email: adminEmail,
        newPassword: 'Ab1',
        auth,
        db,
      }),
    ).rejects.toThrow('at least 6 characters');

    await expect(
      resetAdminPassword({
        email: adminEmail,
        newPassword: 'alllowercase1',
        auth,
        db,
      }),
    ).rejects.toThrow('uppercase letter');

    await expect(
      resetAdminPassword({
        email: adminEmail,
        newPassword: 'ALLUPPERCASE1',
        auth,
        db,
      }),
    ).rejects.toThrow('lowercase letter');
  });

  it('Resets admin password via Better Auth, revokes existing sessions, and preserves account identity', async () => {
    const beforeUser = await db.collection('user').findOne({ email: adminEmail });
    expect(beforeUser).toBeTruthy();

    // Sign in with old password to create an active session
    const oldLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: oldPassword }),
    });
    expect(oldLoginRes.status).toBe(200);
    const oldCookie = extractCookieHeader(oldLoginRes);

    const meBefore = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: oldCookie },
    });
    expect(meBefore.status).toBe(200);

    // Perform controlled reset
    const result = await resetAdminPassword({
      email: adminEmail,
      newPassword,
      auth,
      db,
    });
    expect(result).toEqual({ email: adminEmail, sessionsRevoked: true });

    // Existing session is revoked
    const meAfter = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: oldCookie },
    });
    expect(meAfter.status).toBe(401);

    // Old password no longer works
    const oldPasswordRetry = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: oldPassword }),
    });
    expect(oldPasswordRetry.status).not.toBe(200);

    // New password works and preserves account ID and role
    const newLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: newPassword }),
    });
    expect(newLoginRes.status).toBe(200);
    const newCookie = extractCookieHeader(newLoginRes);

    const meNew = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: newCookie },
    });
    expect(meNew.status).toBe(200);
    const meNewJson = (await meNew.json()) as {
      data: { id: string; role: string; name: string; email: string };
    };
    expect(meNewJson.data.role).toBe('admin');
    expect(meNewJson.data.email).toBe(adminEmail);
    expect(meNewJson.data.name).toBe('Reset Test Admin');

    const afterUser = await db.collection('user').findOne({ email: adminEmail });
    expect(String(afterUser?._id)).toBe(String(beforeUser?._id));
    expect(afterUser?.role).toBe('admin');
  });
});
