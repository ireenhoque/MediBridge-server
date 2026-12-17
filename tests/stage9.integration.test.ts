import 'dotenv/config';
import type { Server } from 'node:http';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { SavedSpecialist } from '../src/modules/wishlist/savedSpecialist.model.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { seedDepartments } from '../src/scripts/seedDepartments.js';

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

describe('Stage 9 — Saved Specialists / Patient Wishlist', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';
  let adminCookie = '';
  let verifiedDoctorId = '';
  let unverifiedDoctorId = '';
  let inactiveDoctorId = '';

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
    }
    await Department.deleteMany({});
    await DoctorProfile.deleteMany({});
    await SavedSpecialist.deleteMany({});
    await SavedSpecialist.syncIndexes();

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
      name: 'Stage9 Admin',
      email: 'admin9@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin9@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S9 One',
        email: 'p1_s9@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S9 Two',
        email: 'p2_s9@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const registerOp = async (name: string, email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password: 'DoctorPassword1', role: 'operator' }),
      });
      return extractCookieHeader(r);
    };

    operatorCookie = await registerOp('Dr. S9 Verified', 'doc1_s9@medibridge.demo');
    const op2Cookie = await registerOp('Dr. S9 Pending', 'doc2_s9@medibridge.demo');
    const op3Cookie = await registerOp('Dr. S9 Inactive', 'doc3_s9@medibridge.demo');

    const createProfile = async (cookie: string, payload: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/api/doctors/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(payload),
      });
      return ((await r.json()) as { data: { _id: string } }).data._id;
    };

    verifiedDoctorId = await createProfile(operatorCookie, {
      fullName: 'Dr. S9 Verified',
      departmentSlug: 'cardiology',
      specialty: 'Cardiology',
      qualifications: 'MBBS, MD',
      experienceYears: 12,
      registrationNumber: 'BMDC-9001',
      consultationFee: 1100,
      location: 'Dhaka',
      clinicName: 'Metro Heart',
      bio: 'Senior cardiologist.',
      languages: ['English'],
      consultationType: 'both',
      isActive: true,
    });
    await fetch(`${baseUrl}/api/admin/doctors/${verifiedDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });

    unverifiedDoctorId = await createProfile(op2Cookie, {
      fullName: 'Dr. S9 Pending',
      departmentSlug: 'neurology',
      specialty: 'Neurology',
      qualifications: 'MBBS, FCPS',
      experienceYears: 6,
      registrationNumber: 'BMDC-9002',
      consultationFee: 800,
      location: 'Dhaka',
      clinicName: 'Neuro Clinic',
      bio: 'Pending verification.',
      languages: ['English'],
      consultationType: 'online',
      isActive: true,
    });

    inactiveDoctorId = await createProfile(op3Cookie, {
      fullName: 'Dr. S9 Inactive',
      departmentSlug: 'dermatology',
      specialty: 'Dermatology',
      qualifications: 'MBBS, DDV',
      experienceYears: 8,
      registrationNumber: 'BMDC-9003',
      consultationFee: 700,
      location: 'Dhaka',
      clinicName: 'Skin Care',
      bio: 'Currently inactive.',
      languages: ['English'],
      consultationType: 'online',
      isActive: false,
    });
    await fetch(`${baseUrl}/api/admin/doctors/${inactiveDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces unique compound index and patient-only authorization (401/403)', async () => {
    const indexes = await SavedSpecialist.collection.indexes();
    const hasCompoundUnique = indexes.some(
      (idx) =>
        idx.unique === true &&
        idx.key &&
        idx.key.patientId === 1 &&
        idx.key.doctorId === 1,
    );
    expect(hasCompoundUnique).toBe(true);

    expect((await fetch(`${baseUrl}/api/saved-specialists`)).status).toBe(401);
    expect(
      (await fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, { method: 'POST' }))
        .status,
    ).toBe(401);

    expect(
      (await fetch(`${baseUrl}/api/saved-specialists`, { headers: { Cookie: operatorCookie } }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/saved-specialists`, { headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(403);
  });

  it('Rejects invalid, nonexistent, unverified, and inactive doctor IDs', async () => {
    const invalidRes = await fetch(`${baseUrl}/api/saved-specialists/not-an-id`, {
      method: 'POST',
      headers: { Cookie: patient1Cookie },
    });
    expect(invalidRes.status).toBe(400);

    const nonexistentRes = await fetch(
      `${baseUrl}/api/saved-specialists/${new Types.ObjectId().toString()}`,
      { method: 'POST', headers: { Cookie: patient1Cookie } },
    );
    expect(nonexistentRes.status).toBe(404);

    const unverifiedRes = await fetch(
      `${baseUrl}/api/saved-specialists/${unverifiedDoctorId}`,
      { method: 'POST', headers: { Cookie: patient1Cookie } },
    );
    expect(unverifiedRes.status).toBe(404);

    const inactiveRes = await fetch(
      `${baseUrl}/api/saved-specialists/${inactiveDoctorId}`,
      { method: 'POST', headers: { Cookie: patient1Cookie } },
    );
    expect(inactiveRes.status).toBe(404);
  });

  it('Saves, rejects duplicates (409), isolates per patient, populates safe fields, and removes', async () => {
    // Initially empty
    const emptyRes = await fetch(`${baseUrl}/api/saved-specialists`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(emptyRes.status).toBe(200);
    expect(((await emptyRes.json()) as { data: unknown[] }).data).toEqual([]);

    // Concurrent duplicate save attempts -> exactly one 201 and one 409
    const [s1, s2] = await Promise.all([
      fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, {
        method: 'POST',
        headers: { Cookie: patient1Cookie },
      }),
      fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, {
        method: 'POST',
        headers: { Cookie: patient1Cookie },
      }),
    ]);
    expect([s1.status, s2.status].sort()).toEqual([201, 409]);

    // Sequential duplicate save -> 409
    const dupRes = await fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, {
      method: 'POST',
      headers: { Cookie: patient1Cookie },
    });
    expect(dupRes.status).toBe(409);

    // Patient 1 sees safe populated doctor info (no userId)
    const list1 = await fetch(`${baseUrl}/api/saved-specialists`, {
      headers: { Cookie: patient1Cookie },
    });
    const list1Json = (await list1.json()) as {
      data: Array<{ _id: string; fullName: string; consultationFee: number; userId?: string }>;
    };
    expect(list1Json.data).toHaveLength(1);
    expect(list1Json.data[0]._id).toBe(verifiedDoctorId);
    expect(list1Json.data[0].fullName).toBe('Dr. S9 Verified');
    expect(list1Json.data[0].consultationFee).toBe(1100);
    expect(list1Json.data[0].userId).toBeUndefined();

    // Patient 2's wishlist is isolated and cannot delete Patient 1's entry
    const list2 = await fetch(`${baseUrl}/api/saved-specialists`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(((await list2.json()) as { data: unknown[] }).data).toEqual([]);

    const p2Delete = await fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, {
      method: 'DELETE',
      headers: { Cookie: patient2Cookie },
    });
    expect(p2Delete.status).toBe(404);

    // If doctor later becomes inactive, GET /api/saved-specialists excludes them safely
    await DoctorProfile.updateOne({ _id: verifiedDoctorId }, { $set: { isActive: false } });
    const inactiveFiltered = await fetch(`${baseUrl}/api/saved-specialists`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(((await inactiveFiltered.json()) as { data: unknown[] }).data).toEqual([]);
    await DoctorProfile.updateOne({ _id: verifiedDoctorId }, { $set: { isActive: true } });

    // Patient 1 removes saved specialist
    const delRes = await fetch(`${baseUrl}/api/saved-specialists/${verifiedDoctorId}`, {
      method: 'DELETE',
      headers: { Cookie: patient1Cookie },
    });
    expect(delRes.status).toBe(200);

    const afterDel = await fetch(`${baseUrl}/api/saved-specialists`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(((await afterDel.json()) as { data: unknown[] }).data).toEqual([]);
  });
});
