import 'dotenv/config';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment } from '../src/modules/appointments/appointment.model.js';
import { DoctorAvailability } from '../src/modules/availability/availability.model.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { UserProfile } from '../src/modules/users/userProfile.model.js';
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

function getFutureDateStr(daysAhead = 4): string {
  return new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

describe('Stage 5 — Dashboards, Consultation Records, Profile & Admin Users', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operator1Cookie = '';
  let operator2Cookie = '';
  let adminCookie = '';
  let appointmentId = '';

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
    }
    await Department.deleteMany({});
    await DoctorProfile.deleteMany({});
    await DoctorAvailability.deleteMany({});
    await Appointment.deleteMany({});
    await UserProfile.deleteMany({});
    await Appointment.syncIndexes();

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
      name: 'Stage5 Admin',
      email: 'admin5@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin5@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S5 One',
        email: 'p1_s5@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S5 Two',
        email: 'p2_s5@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S5 One',
        email: 'doc1_s5@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator1Cookie = extractCookieHeader(op1);

    const op2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S5 Two',
        email: 'doc2_s5@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator2Cookie = extractCookieHeader(op2);

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        fullName: 'Dr. S5 One',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 9,
        registrationNumber: 'BMDC-5001',
        consultationFee: 55,
        location: 'Dhaka',
        clinicName: 'Care Heart Clinic',
        bio: 'Cardiology specialist.',
        languages: ['English'],
        consultationType: 'both',
      }),
    });
    const doctorId = ((await docRes.json()) as { data: { _id: string } }).data._id;

    await fetch(`${baseUrl}/api/admin/doctors/${doctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });

    await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          isWorking: true,
          startTime: '09:00',
          endTime: '11:00',
          breaks: [],
        })),
        unavailableDates: [],
      }),
    });

    const targetDate = getFutureDateStr(4);
    const slotsRes = await fetch(`${baseUrl}/api/slots/doctor/${doctorId}?date=${targetDate}`);
    const slotStart = ((await slotsRes.json()) as { data: { slots: Array<{ startTime: string }> } })
      .data.slots[0].startTime;

    const bookRes = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        doctorId,
        slotStart,
        consultationType: 'online',
        symptoms: 'Intermittent palpitations.',
      }),
    });
    appointmentId = ((await bookRes.json()) as { data: { _id: string } }).data._id;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces operator ownership and appointment status for consultation notes & prescriptions', async () => {
    // Pending appointment cannot receive consultation notes
    const pendingRes = await fetch(`${baseUrl}/api/appointments/${appointmentId}/consultation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({ consultationNotes: 'Initial note' }),
    });
    expect(pendingRes.status).toBe(400);

    // Confirm appointment
    await fetch(`${baseUrl}/api/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({ status: 'confirmed' }),
    });

    // Patient and other operator cannot update consultation record
    const patientAttempt = await fetch(`${baseUrl}/api/appointments/${appointmentId}/consultation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ consultationNotes: 'Self note' }),
    });
    expect(patientAttempt.status).toBe(403);

    const otherOpAttempt = await fetch(`${baseUrl}/api/appointments/${appointmentId}/consultation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator2Cookie },
      body: JSON.stringify({ consultationNotes: 'Unauthorized note' }),
    });
    expect(otherOpAttempt.status).toBe(403);

    // Owning operator can save notes and prescription
    const okRes = await fetch(`${baseUrl}/api/appointments/${appointmentId}/consultation`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        consultationNotes: 'ECG recommended; monitor resting heart rate.',
        prescription: {
          medications: 'Magnesium 200mg daily',
          instructions: 'Take after evening meal for 14 days.',
        },
      }),
    });
    expect(okRes.status).toBe(200);

    // Patient 1 can view own consultation record; Patient 2 is blocked
    const p1Get = await fetch(`${baseUrl}/api/appointments/${appointmentId}`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(p1Get.status).toBe(200);
    const p1Json = (await p1Get.json()) as {
      data: { consultationNotes: string; prescription: { medications: string } };
    };
    expect(p1Json.data.consultationNotes).toContain('ECG recommended');
    expect(p1Json.data.prescription.medications).toBe('Magnesium 200mg daily');

    const p2Get = await fetch(`${baseUrl}/api/appointments/${appointmentId}`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(p2Get.status).toBe(403);
  });

  it('Updates user profile safely without allowing role escalation', async () => {
    const res = await fetch(`${baseUrl}/api/users/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        name: 'Patient S5 Updated',
        phone: '+8801700000000',
        bio: 'Allergic to penicillin.',
        role: 'admin',
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { name: string; phone: string; bio: string; role: string };
    };
    expect(json.data.name).toBe('Patient S5 Updated');
    expect(json.data.phone).toBe('+8801700000000');
    expect(json.data.role).toBe('patient');
  });

  it('Restricts /api/users/admin/list to admin only', async () => {
    const nonAdmin = await fetch(`${baseUrl}/api/users/admin/list`, {
      headers: { Cookie: operator1Cookie },
    });
    expect(nonAdmin.status).toBe(403);

    const adminRes = await fetch(`${baseUrl}/api/users/admin/list`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminRes.status).toBe(200);
    const json = (await adminRes.json()) as {
      data: Array<{ email: string; role: string; password?: string }>;
    };
    expect(json.data.length).toBeGreaterThanOrEqual(5);
    expect(json.data[0].password).toBeUndefined();
  });

  it('Allows admin to view and update own profile safely without exposing credentials', async () => {
    const patchRes = await fetch(`${baseUrl}/api/users/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Updated Stage5 Admin',
        phone: '+8801711111111',
        bio: 'Platform operations lead.',
        userId: 'other-user-id',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      data: { name: string; phone: string; bio: string; role: string };
    };
    expect(patchJson.data.name).toBe('Updated Stage5 Admin');
    expect(patchJson.data.phone).toBe('+8801711111111');
    expect(patchJson.data.bio).toBe('Platform operations lead.');
    expect(patchJson.data.role).toBe('admin');

    const meRes = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: adminCookie },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      data: { name: string; role: string; password?: string };
    };
    expect(meJson.data.name).toBe('Updated Stage5 Admin');
    expect(meJson.data.role).toBe('admin');
    expect(meJson.data.password).toBeUndefined();
  });
});
