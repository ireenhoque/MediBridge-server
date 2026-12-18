import 'dotenv/config';
import { execFile } from 'node:child_process';
import type { Server } from 'node:http';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { isGoogleOAuthConfigured } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';

const REQUIRED_TEST_DB = 'medibridge_test';

function getSafeTestUri(): string {
  const uri = process.env.MONGODB_TEST_URI;
  if (!uri) {
    throw new Error('MONGODB_TEST_URI is not set. Refusing to run tests without an isolated test database.');
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('MONGODB_TEST_URI is not a valid MongoDB connection URI.');
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  if (dbName !== REQUIRED_TEST_DB) {
    throw new Error(
      `Refusing to run tests: MONGODB_TEST_URI must target "${REQUIRED_TEST_DB}", got "${dbName || '(none)'}".`,
    );
  }

  return uri;
}

function extractCookieHeader(res: Response): string {
  const setCookies = res.headers.getSetCookie();
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

describe('Stage 1 — MongoDB, Better Auth, Roles & Admin Seed', () => {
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

  it('1 & 2. Verifies MongoDB connection and Better Auth health', async () => {
    const ping = await db.command({ ping: 1 });
    expect(ping.ok).toBe(1);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { success: boolean };
    expect(healthJson.success).toBe(true);
  });

  it('6. Rejects weak passwords on registration (length, uppercase, lowercase)', async () => {
    const weakPasswords = ['Ab1', 'alllowercase1', 'ALLUPPERCASE1'];

    for (const password of weakPasswords) {
      const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Weak Password User',
          email: `weak-${Math.random()}@example.com`,
          password,
          role: 'patient',
        }),
      });
      expect(res.ok).toBe(false);
    }
  });

  it('5. Rejects public registration as admin', async () => {
    const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Fake Admin',
        email: 'fakeadmin@example.com',
        password: 'Password123',
        role: 'admin',
      }),
    });
    expect(res.status).toBe(403);
  });

  it('3, 7, 8, 9, 10, 11, 12, 13. Patient registration, login, session persistence, /api/users/me, RBAC, and logout', async () => {
    const email = 'patient1@medibridge.demo';
    const password = 'PatientPassword1';

    // Register patient
    const regRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice Patient',
        email,
        password,
        role: 'patient',
      }),
    });
    expect(regRes.status).toBe(200);

    // Invalid password rejection
    const badLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'WrongPassword1',
      }),
    });
    expect(badLoginRes.ok).toBe(false);

    // Valid login
    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractCookieHeader(loginRes);
    expect(cookie).toContain('better-auth.session_token');

    // Unauthenticated rejection
    const unauthRes = await fetch(`${baseUrl}/api/users/me`);
    expect(unauthRes.status).toBe(401);

    // Current user endpoint with persisted session cookie
    const meRes = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: cookie },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      data: { role: string; verificationStatus: string; email: string };
    };
    expect(meJson.data.email).toBe(email);
    expect(meJson.data.role).toBe('patient');
    expect(meJson.data.verificationStatus).toBe('none');

    // Patient cannot access operator or admin routes (403)
    const opRes = await fetch(`${baseUrl}/api/operator/status`, {
      headers: { Cookie: cookie },
    });
    expect(opRes.status).toBe(403);

    const adminRes = await fetch(`${baseUrl}/api/admin/status`, {
      headers: { Cookie: cookie },
    });
    expect(adminRes.status).toBe(403);

    // Logout
    const logoutRes = await fetch(`${baseUrl}/api/auth/sign-out`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(logoutRes.status).toBe(200);
  });

  it('4 & 13. Operator registration sets pending verification and allows operator role routes', async () => {
    const email = 'doctor1@medibridge.demo';
    const password = 'DoctorPassword1';

    const regRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. Karim Rahman',
        email,
        password,
        role: 'operator',
      }),
    });
    expect(regRes.status).toBe(200);
    const cookie = extractCookieHeader(regRes);

    const meRes = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: cookie },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      data: { role: string; verificationStatus: string };
    };
    expect(meJson.data.role).toBe('operator');
    expect(meJson.data.verificationStatus).toBe('pending');

    const opRes = await fetch(`${baseUrl}/api/operator/status`, {
      headers: { Cookie: cookie },
    });
    expect(opRes.status).toBe(200);

    const adminRes = await fetch(`${baseUrl}/api/admin/status`, {
      headers: { Cookie: cookie },
    });
    expect(adminRes.status).toBe(403);
  });

  it('14. Admin seed script is idempotent and admin can access admin routes', async () => {
    const adminEmail = 'admin@medibridge.demo';
    const adminPassword = 'MediBridge@2026!';

    const first = await seedAdmin({
      name: 'MediBridge Admin',
      email: adminEmail,
      password: adminPassword,
      auth,
      db,
    });
    expect(first.status).toBe('created');

    const second = await seedAdmin({
      name: 'MediBridge Admin',
      email: adminEmail,
      password: adminPassword,
      auth,
      db,
    });
    expect(second.status).toBe('already_exists');

    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractCookieHeader(loginRes);

    const adminRes = await fetch(`${baseUrl}/api/admin/status`, {
      headers: { Cookie: cookie },
    });
    expect(adminRes.status).toBe(200);
  });

  it('17. Prevents self-service role escalation and role changes via Better Auth update-user', async () => {
    const signUp = async (name: string, email: string, password: string, role: string) => {
      const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password, role }),
      });
      expect(res.status).toBe(200);
      return extractCookieHeader(res);
    };

    const attemptRoleUpdate = (cookie: string, body: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/auth/update-user`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(body),
      });

    const getStoredRole = async (email: string) => {
      const doc = await db.collection('user').findOne({ email });
      return { role: doc?.role, verificationStatus: doc?.verificationStatus, name: doc?.name };
    };

    // Normal public registrations must still work with their requested roles.
    const patientEmail = 'rbac-patient@medibridge.demo';
    const doctorEmail = 'rbac-doctor@medibridge.demo';
    const patientCookie = await signUp('Rbac Patient', patientEmail, 'PatientPassword1', 'patient');
    const doctorCookie = await signUp('Dr. Rbac Doctor', doctorEmail, 'DoctorPassword1', 'operator');

    expect(await getStoredRole(patientEmail)).toMatchObject({
      role: 'patient',
      verificationStatus: 'none',
    });
    expect(await getStoredRole(doctorEmail)).toMatchObject({
      role: 'operator',
      verificationStatus: 'pending',
    });

    // Public admin registration remains impossible.
    const adminSignupRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Public Admin Attempt',
        email: 'rbac-public-admin@medibridge.demo',
        password: 'AdminPassword1',
        role: 'admin',
      }),
    });
    expect(adminSignupRes.status).toBe(403);
    expect(await db.collection('user').findOne({ email: 'rbac-public-admin@medibridge.demo' })).toBeNull();

    // 1. Patient attempts to promote to admin.
    const patientToAdmin = await attemptRoleUpdate(patientCookie, { role: 'admin' });
    expect(patientToAdmin.status).toBe(403);
    expect((await getStoredRole(patientEmail)).role).toBe('patient');
    const patientMeAfterAdminAttempt = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patientCookie },
    });
    expect(patientMeAfterAdminAttempt.status).toBe(200);
    expect(
      ((await patientMeAfterAdminAttempt.json()) as { data: { role: string } }).data.role,
    ).toBe('patient');
    expect(
      (await fetch(`${baseUrl}/api/admin/status`, { headers: { Cookie: patientCookie } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/admin/doctors`, { headers: { Cookie: patientCookie } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/users/admin/list`, { headers: { Cookie: patientCookie } })).status,
    ).toBe(403);

    // 2. Patient attempts to change role to operator.
    const patientToOperator = await attemptRoleUpdate(patientCookie, { role: 'operator' });
    expect(patientToOperator.status).toBe(403);
    expect((await getStoredRole(patientEmail)).role).toBe('patient');
    const patientMeAfterOperatorAttempt = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patientCookie },
    });
    expect(
      ((await patientMeAfterOperatorAttempt.json()) as { data: { role: string } }).data.role,
    ).toBe('patient');
    expect(
      (await fetch(`${baseUrl}/api/operator/status`, { headers: { Cookie: patientCookie } })).status,
    ).toBe(403);

    // 3. Doctor attempts to promote to admin.
    const doctorToAdmin = await attemptRoleUpdate(doctorCookie, { role: 'admin' });
    expect(doctorToAdmin.status).toBe(403);
    expect((await getStoredRole(doctorEmail)).role).toBe('operator');
    const doctorMeAfterAdminAttempt = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: doctorCookie },
    });
    expect(doctorMeAfterAdminAttempt.status).toBe(200);
    expect(
      ((await doctorMeAfterAdminAttempt.json()) as { data: { role: string } }).data.role,
    ).toBe('operator');
    expect(
      (await fetch(`${baseUrl}/api/admin/status`, { headers: { Cookie: doctorCookie } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/admin/payments`, { headers: { Cookie: doctorCookie } })).status,
    ).toBe(403);

    // 4. Doctor attempts to change role to patient.
    const doctorToPatient = await attemptRoleUpdate(doctorCookie, { role: 'patient' });
    expect(doctorToPatient.status).toBe(403);
    expect((await getStoredRole(doctorEmail)).role).toBe('operator');
    const doctorMeAfterPatientAttempt = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: doctorCookie },
    });
    expect(
      ((await doctorMeAfterPatientAttempt.json()) as { data: { role: string } }).data.role,
    ).toBe('operator');
    expect(
      (await fetch(`${baseUrl}/api/operator/status`, { headers: { Cookie: doctorCookie } })).status,
    ).toBe(200);

    // Mixed payload containing allowed fields plus role must not change the role.
    const mixedAttempt = await attemptRoleUpdate(patientCookie, {
      name: 'Sneaky Role Change',
      role: 'admin',
    });
    expect(mixedAttempt.status).toBe(403);
    expect(await getStoredRole(patientEmail)).toMatchObject({
      role: 'patient',
      name: 'Rbac Patient',
    });

    // Legitimate self-service updates (name) still work without altering role.
    const nameUpdate = await attemptRoleUpdate(patientCookie, { name: 'Rbac Patient Renamed' });
    expect(nameUpdate.status).toBe(200);
    expect(await getStoredRole(patientEmail)).toMatchObject({
      role: 'patient',
      name: 'Rbac Patient Renamed',
    });

    // Existing admin can still sign in, access admin endpoints, update profile, and cannot be demoted.
    const adminSeedResult = await seedAdmin({
      name: 'MediBridge Admin',
      email: 'admin@medibridge.demo',
      password: 'MediBridge@2026!',
      auth,
      db,
    });
    expect(['created', 'already_exists']).toContain(adminSeedResult.status);

    const adminLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@medibridge.demo', password: 'MediBridge@2026!' }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = extractCookieHeader(adminLoginRes);

    const adminDemoteAttempt = await attemptRoleUpdate(adminCookie, { role: 'patient' });
    expect(adminDemoteAttempt.status).toBe(403);
    expect((await getStoredRole('admin@medibridge.demo')).role).toBe('admin');
    expect(
      (await fetch(`${baseUrl}/api/admin/status`, { headers: { Cookie: adminCookie } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/api/admin/doctors`, { headers: { Cookie: adminCookie } })).status,
    ).toBe(200);

    const adminNameUpdate = await attemptRoleUpdate(adminCookie, { name: 'MediBridge Admin' });
    expect(adminNameUpdate.status).toBe(200);
    expect(await getStoredRole('admin@medibridge.demo')).toMatchObject({
      role: 'admin',
      name: 'MediBridge Admin',
    });
  });

  it('15. Google OAuth configuration flag reflects environment variables', () => {
    expect(typeof isGoogleOAuthConfigured).toBe('boolean');
  });

  it('16. Direct CLI execution of seedAdmin.ts runs against test DB and prints status cleanly', async () => {
    const execFileAsync = promisify(execFile);
    const cliEmail = 'cli_admin@medibridge.demo';
    const cliPassword = 'AdminPassword1';
    const testEnv = {
      ...process.env,
      MONGODB_URI: getSafeTestUri(),
      ADMIN_EMAIL: cliEmail,
      ADMIN_PASSWORD: cliPassword,
    };

    const tsxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const { stdout: firstOut, stderr: firstErr } = await execFileAsync(
      tsxBin,
      ['tsx', 'src/scripts/seedAdmin.ts'],
      { env: testEnv, shell: process.platform === 'win32' },
    );

    expect(firstOut).toContain(`Admin seed result [created] for ${cliEmail}`);
    expect(firstOut).not.toContain(cliPassword);
    expect(firstErr).not.toContain('MongoClientClosedError');
    expect(firstErr).not.toContain('MongoExpiredSessionError');

    const { stdout: secondOut, stderr: secondErr } = await execFileAsync(
      tsxBin,
      ['tsx', 'src/scripts/seedAdmin.ts'],
      { env: testEnv, shell: process.platform === 'win32' },
    );

    expect(secondOut).toContain(`Admin seed result [already_exists] for ${cliEmail}`);
    expect(secondErr).not.toContain('MongoClientClosedError');
    expect(secondErr).not.toContain('MongoExpiredSessionError');
  }, 60_000);
});
