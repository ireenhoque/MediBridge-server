import 'dotenv/config';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { seedDepartments } from '../src/scripts/seedDepartments.js';

const REQUIRED_TEST_DB = 'medibridge_test';

function getSafeTestUri(): string {
  const uri = process.env.MONGODB_TEST_URI;
  if (!uri) {
    throw new Error('MONGODB_TEST_URI is not set.');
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

function extractCookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

describe('Stage 3 — Doctor Profiles, Departments API & Role Verification', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patientCookie = '';
  let operator1Cookie = '';
  let operator2Cookie = '';
  let adminCookie = '';
  let verifiedDoctorId = '';
  let unverifiedDoctorId = '';

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    if (db.databaseName !== REQUIRED_TEST_DB) {
      throw new Error(`Safety check failed: "${db.databaseName}" !== "${REQUIRED_TEST_DB}"`);
    }

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
    }
    await Department.deleteMany({});
    await DoctorProfile.deleteMany({});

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

    // Seed admin and departments
    await seedAdmin({
      name: 'Stage3 Admin',
      email: 'admin3@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    // Sign in admin
    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin3@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    // Register patient & two operators
    const pReg = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient Three',
        email: 'patient3@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patientCookie = extractCookieHeader(pReg);

    const op1Reg = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. Verified One',
        email: 'doc1@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator1Cookie = extractCookieHeader(op1Reg);

    const op2Reg = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. Pending Two',
        email: 'doc2@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator2Cookie = extractCookieHeader(op2Reg);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces operator-only doctor profile management and blocks client escalation of verification/rating', async () => {
    // Patient cannot create doctor profile (403)
    const patientAttempt = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: patientCookie },
      body: JSON.stringify({ fullName: 'Fake Doc' }),
    });
    expect(patientAttempt.status).toBe(403);

    // Operator 1 tries to pass verificationStatus: 'verified' and averageRating: 5
    const op1Res = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        fullName: 'Dr. Verified One',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 11,
        registrationNumber: 'BMDC-1001',
        consultationFee: 65,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
        bio: 'Experienced cardiologist focusing on preventive heart care.',
        languages: ['English', 'Bengali'],
        consultationType: 'both',
        verificationStatus: 'verified',
        averageRating: 5,
        reviewCount: 100,
      }),
    });
    expect(op1Res.status).toBe(201);
    const op1Json = (await op1Res.json()) as {
      data: { _id: string; verificationStatus: string; averageRating: number; reviewCount: number };
    };
    verifiedDoctorId = op1Json.data._id;
    expect(op1Json.data.verificationStatus).toBe('pending');
    expect(op1Json.data.averageRating).toBe(0);
    expect(op1Json.data.reviewCount).toBe(0);

    // Operator 2 creates pending profile
    const op2Res = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator2Cookie },
      body: JSON.stringify({
        fullName: 'Dr. Pending Two',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        qualifications: 'MBBS, FCPS',
        experienceYears: 8,
        registrationNumber: 'BMDC-1002',
        consultationFee: 50,
        location: 'Chattogram',
        clinicName: 'Bayview Neuro',
        bio: 'Neurology specialist focusing on migraine and neuropathy.',
        languages: ['English'],
        consultationType: 'online',
      }),
    });
    expect(op2Res.status).toBe(201);
    const op2Json = (await op2Res.json()) as { data: { _id: string } };
    unverifiedDoctorId = op2Json.data._id;
  });

  it('Enforces admin-only department & doctor verification management and idempotent department seeding', async () => {
    const rerunSeed = await seedDepartments();
    expect(rerunSeed.inserted).toBe(0);
    expect(rerunSeed.existing).toBe(6);

    // Non-admin cannot verify doctors or create departments
    const nonAdminVerify = await fetch(`${baseUrl}/api/admin/doctors/${verifiedDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });
    expect(nonAdminVerify.status).toBe(403);

    const nonAdminDept = await fetch(`${baseUrl}/api/admin/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patientCookie },
      body: JSON.stringify({
        name: 'Oncology',
        description: 'Comprehensive cancer care and clinical consultations.',
      }),
    });
    expect(nonAdminDept.status).toBe(403);

    // Admin verifies doctor 1
    const adminVerify = await fetch(`${baseUrl}/api/admin/doctors/${verifiedDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });
    expect(adminVerify.status).toBe(200);

    // Admin creates department and prevents duplicates
    const createDept = await fetch(`${baseUrl}/api/admin/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Psychiatry',
        description: 'Mental health evaluations, therapy guidance, and psychiatric care.',
      }),
    });
    expect(createDept.status).toBe(201);

    const dupDept = await fetch(`${baseUrl}/api/admin/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Psychiatry',
        description: 'Duplicate department test.',
      }),
    });
    expect(dupDept.status).toBe(409);
  });

  it('Returns only verified doctors in public search, supports department/fee filters & pagination, and excludes unverified doctors', async () => {
    // Public search returns only verified doctor 1
    const searchRes = await fetch(`${baseUrl}/api/doctors?department=cardiology&minFee=50&maxFee=80&page=1&limit=5`);
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      data: {
        items: Array<{ _id: string; fullName: string; userId?: string }>;
        pagination: { total: number; page: number; limit: number; totalPages: number };
      };
    };
    expect(searchJson.data.items).toHaveLength(1);
    expect(searchJson.data.items[0]._id).toBe(verifiedDoctorId);
    expect(searchJson.data.items[0].userId).toBeUndefined();
    expect(searchJson.data.pagination.total).toBe(1);

    // Unverified doctor excluded from search and /:id
    const unverifiedSearch = await fetch(`${baseUrl}/api/doctors?department=neurology`);
    const unverifiedSearchJson = (await unverifiedSearch.json()) as {
      data: { items: unknown[]; pagination: { total: number } };
    };
    expect(unverifiedSearchJson.data.items).toHaveLength(0);

    const unverifiedDetail = await fetch(`${baseUrl}/api/doctors/${unverifiedDoctorId}`);
    expect(unverifiedDetail.status).toBe(404);

    // Verified doctor accessible by /:id
    const verifiedDetail = await fetch(`${baseUrl}/api/doctors/${verifiedDoctorId}`);
    expect(verifiedDetail.status).toBe(200);
  });

  it('Returns authoritative database role on /api/users/me for login role verification', async () => {
    const patientMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patientCookie },
    });
    const patientJson = (await patientMe.json()) as { data: { role: string } };
    expect(patientJson.data.role).toBe('patient');

    const adminMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: adminCookie },
    });
    const adminJson = (await adminMe.json()) as { data: { role: string } };
    expect(adminJson.data.role).toBe('admin');
  });
});
