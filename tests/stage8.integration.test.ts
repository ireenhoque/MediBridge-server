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
import { Review } from '../src/modules/reviews/review.model.js';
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

describe('Stage 8 — Patient Reviews, Doctor Rating Aggregation & Privacy', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';
  let adminCookie = '';
  let doctorId = '';
  let completedAppt1Id = '';
  let completedAppt2Id = '';
  let completedAppt3Id = '';
  let pendingApptId = '';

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
    await Review.deleteMany({});
    await Appointment.syncIndexes();
    await Review.syncIndexes();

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
      name: 'Stage8 Admin',
      email: 'admin8@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin8@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S8 One',
        email: 'p1_s8@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S8 Two',
        email: 'p2_s8@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S8 Verified',
        email: 'doc_s8@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operatorCookie = extractCookieHeader(op);

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        fullName: 'Dr. S8 Verified',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 11,
        registrationNumber: 'BMDC-8001',
        consultationFee: 900,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
        bio: 'Cardiologist.',
        languages: ['English'],
        consultationType: 'both',
      }),
    });
    doctorId = ((await docRes.json()) as { data: { _id: string } }).data._id;

    await fetch(`${baseUrl}/api/admin/doctors/${doctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });

    await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          isWorking: true,
          startTime: '09:00',
          endTime: '13:00',
          breaks: [],
        })),
        unavailableDates: [],
      }),
    });

    const slotsRes = await fetch(
      `${baseUrl}/api/slots/doctor/${doctorId}?date=${getFutureDateStr(4)}`,
    );
    const slots = ((await slotsRes.json()) as { data: { slots: Array<{ startTime: string }> } })
      .data.slots;

    const bookAndComplete = async (cookie: string, slotStart: string, complete: boolean) => {
      const r = await fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          doctorId,
          slotStart,
          consultationType: 'online',
          symptoms: 'Follow-up heart evaluation.',
        }),
      });
      const id = ((await r.json()) as { data: { _id: string } }).data._id;
      if (complete) {
        await fetch(`${baseUrl}/api/appointments/${id}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
          body: JSON.stringify({ status: 'confirmed' }),
        });
        await fetch(`${baseUrl}/api/appointments/${id}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
          body: JSON.stringify({ status: 'completed' }),
        });
      }
      return id;
    };

    completedAppt1Id = await bookAndComplete(patient1Cookie, slots[0].startTime, true);
    completedAppt2Id = await bookAndComplete(patient1Cookie, slots[1].startTime, true);
    completedAppt3Id = await bookAndComplete(patient2Cookie, slots[2].startTime, true);
    pendingApptId = await bookAndComplete(patient1Cookie, slots[3].startTime, false);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces authentication, patient role, ownership, completed status, and input validation', async () => {
    // 401 unauthenticated
    const unauth = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appointmentId: completedAppt1Id,
        rating: 5,
        comment: 'Great doctor.',
      }),
    });
    expect(unauth.status).toBe(401);

    // 403 non-patient (operator)
    const nonPatient = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        appointmentId: completedAppt1Id,
        rating: 5,
        comment: 'Self review attempt.',
      }),
    });
    expect(nonPatient.status).toBe(403);

    // 403 reviewing another patient's appointment
    const wrongOwner = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
      body: JSON.stringify({
        appointmentId: completedAppt1Id,
        rating: 5,
        comment: 'Reviewing someone else.',
      }),
    });
    expect(wrongOwner.status).toBe(403);

    // 400 non-completed appointment
    const notCompleted = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        appointmentId: pendingApptId,
        rating: 5,
        comment: 'Too early to review.',
      }),
    });
    expect(notCompleted.status).toBe(400);

    // 400 invalid rating / short comment
    const invalidRating = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        appointmentId: completedAppt1Id,
        rating: 6,
        comment: 'Invalid rating.',
      }),
    });
    expect(invalidRating.status).toBe(400);
  });

  it('Creates review, prevents concurrent duplicate reviews (409), and aggregates DoctorProfile + operator analytics', async () => {
    // Concurrent submissions for the SAME completed appointment: only one succeeds (201), one gets 409
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
        body: JSON.stringify({
          appointmentId: completedAppt1Id,
          rating: 5,
          comment: 'Very thorough consultation and clear follow-up plan.',
        }),
      }),
      fetch(`${baseUrl}/api/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
        body: JSON.stringify({
          appointmentId: completedAppt1Id,
          rating: 5,
          comment: 'Very thorough consultation and clear follow-up plan.',
        }),
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);

    const okRes = r1.status === 201 ? r1 : r2;
    const json1 = (await okRes.json()) as {
      data: { doctorStats: { averageRating: number; reviewCount: number } };
    };
    expect(json1.data.doctorStats).toEqual({ averageRating: 5, reviewCount: 1 });

    // Duplicate review for same appointment -> 409
    const dupRes = await fetch(`${baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        appointmentId: completedAppt1Id,
        rating: 4,
        comment: 'Duplicate attempt.',
      }),
    });
    expect(dupRes.status).toBe(409);

    // Concurrent review submissions on different completed appointments (4 and 3 -> avg with 5 is 4.0)
    const [c1, c2] = await Promise.all([
      fetch(`${baseUrl}/api/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
        body: JSON.stringify({
          appointmentId: completedAppt2Id,
          rating: 4,
          comment: 'Helpful follow-up consultation.',
        }),
      }),
      fetch(`${baseUrl}/api/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
        body: JSON.stringify({
          appointmentId: completedAppt3Id,
          rating: 3,
          comment: 'Clear advice, slight wait time.',
        }),
      }),
    ]);
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);

    // Verify DoctorProfile and operator analytics reflect exact aggregates (5+4+3)/3 = 4
    const doctor = await DoctorProfile.findById(doctorId).lean();
    expect(doctor?.averageRating).toBe(4);
    expect(doctor?.reviewCount).toBe(3);

    const analyticsRes = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operatorCookie },
    });
    const analyticsJson = (await analyticsRes.json()) as {
      data: { averageRating: number; reviewCount: number };
    };
    expect(analyticsJson.data.averageRating).toBe(4);
    expect(analyticsJson.data.reviewCount).toBe(3);
  });

  it('Returns paginated public doctor reviews without exposing private patient fields', async () => {
    const page1 = await fetch(`${baseUrl}/api/reviews/doctor/${doctorId}?page=1&limit=2`);
    expect(page1.status).toBe(200);
    const p1Json = (await page1.json()) as {
      data: {
        averageRating: number;
        reviewCount: number;
        items: Array<{ patientName: string; patientId?: string; rating: number; comment: string }>;
        pagination: { total: number; page: number; limit: number; totalPages: number };
      };
    };

    expect(p1Json.data.averageRating).toBe(4);
    expect(p1Json.data.reviewCount).toBe(3);
    expect(p1Json.data.items).toHaveLength(2);
    expect(p1Json.data.items[0].patientId).toBeUndefined();
    expect(p1Json.data.pagination).toEqual({
      total: 3,
      page: 1,
      limit: 2,
      totalPages: 2,
    });

    const page2 = await fetch(`${baseUrl}/api/reviews/doctor/${doctorId}?page=2&limit=2`);
    const p2Json = (await page2.json()) as { data: { items: unknown[] } };
    expect(p2Json.data.items).toHaveLength(1);
  });
});
