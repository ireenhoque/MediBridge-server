import 'dotenv/config';
import type { Server } from 'node:http';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment } from '../src/modules/appointments/appointment.model.js';
import { DoctorAvailability } from '../src/modules/availability/availability.model.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { Payment } from '../src/modules/payments/payment.model.js';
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

describe('Stage 7 — Operator Analytics Aggregation & Advanced Doctor Search', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patientCookie = '';
  let operator1Cookie = '';
  let operator2Cookie = '';
  let operator3Cookie = '';
  let adminCookie = '';
  let doctor1Id = '';
  let doctor2Id = '';
  let doctor3Id = '';
  let operator1UserId = '';
  let operator2UserId = '';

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
    await Payment.deleteMany({});
    await Appointment.syncIndexes();
    await Payment.syncIndexes();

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
      name: 'Stage7 Admin',
      email: 'admin7@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin7@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const pReg = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S7',
        email: 'patient_s7@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patientCookie = extractCookieHeader(pReg);

    const registerOperator = async (name: string, email: string) => {
      const r = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password: 'DoctorPassword1', role: 'operator' }),
      });
      const cookie = extractCookieHeader(r);
      const me = await fetch(`${baseUrl}/api/users/me`, { headers: { Cookie: cookie } });
      const userId = ((await me.json()) as { data: { id: string } }).data.id;
      return { cookie, userId };
    };

    const op1 = await registerOperator('Dr. Alpha Heart', 'doc1_s7@medibridge.demo');
    operator1Cookie = op1.cookie;
    operator1UserId = op1.userId;

    const op2 = await registerOperator('Dr. Beta Neuro', 'doc2_s7@medibridge.demo');
    operator2Cookie = op2.cookie;
    operator2UserId = op2.userId;

    const op3 = await registerOperator('Dr. Gamma Heart', 'doc3_s7@medibridge.demo');
    operator3Cookie = op3.cookie;

    const createDoc = async (
      cookie: string,
      payload: Record<string, unknown>,
    ): Promise<string> => {
      const r = await fetch(`${baseUrl}/api/doctors/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(payload),
      });
      const id = ((await r.json()) as { data: { _id: string } }).data._id;
      await fetch(`${baseUrl}/api/admin/doctors/${id}/verify`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ verificationStatus: 'verified' }),
      });
      return id;
    };

    doctor1Id = await createDoc(operator1Cookie, {
      fullName: 'Dr. Alpha Heart',
      departmentSlug: 'cardiology',
      specialty: 'Cardiology',
      qualifications: 'MBBS, MD',
      experienceYears: 12,
      registrationNumber: 'BMDC-7001',
      consultationFee: 1000,
      location: 'Dhaka',
      clinicName: 'Metro Heart',
      bio: 'Senior cardiologist.',
      languages: ['English'],
      consultationType: 'both',
    });

    doctor2Id = await createDoc(operator2Cookie, {
      fullName: 'Dr. Beta Neuro',
      departmentSlug: 'neurology',
      specialty: 'Neurology',
      qualifications: 'MBBS, FCPS',
      experienceYears: 6,
      registrationNumber: 'BMDC-7002',
      consultationFee: 800,
      location: 'Chattogram',
      clinicName: 'Bayview Neuro',
      bio: 'Neurology consultant.',
      languages: ['English'],
      consultationType: 'online',
    });

    doctor3Id = await createDoc(operator3Cookie, {
      fullName: 'Dr. Gamma Heart',
      departmentSlug: 'cardiology',
      specialty: 'Cardiology',
      qualifications: 'MBBS, MD',
      experienceYears: 15,
      registrationNumber: 'BMDC-7003',
      consultationFee: 1500,
      location: 'Dhaka',
      clinicName: 'Apex Heart',
      bio: 'Interventional cardiologist.',
      languages: ['English'],
      consultationType: 'in-person',
    });

    await DoctorProfile.updateOne(
      { _id: doctor1Id },
      { $set: { averageRating: 4.75, reviewCount: 4 } },
    );

    // Seed appointments and payments for Doctor 1 (two months) and Doctor 2 (isolation check)
    const d1ObjId = new Types.ObjectId(doctor1Id);
    const d2ObjId = new Types.ObjectId(doctor2Id);

    const appt1 = await Appointment.create({
      patientId: 'p_1',
      patientName: 'Patient A',
      patientEmail: 'a@example.com',
      doctorId: d1ObjId,
      doctorUserId: operator1UserId,
      doctorName: 'Dr. Alpha Heart',
      departmentSlug: 'cardiology',
      slotStart: new Date('2026-11-10T09:00:00.000Z'),
      slotEnd: new Date('2026-11-10T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 1000,
      symptoms: 'Chest pain',
      status: 'completed',
      paymentStatus: 'paid',
    });

    const appt2 = await Appointment.create({
      patientId: 'p_2',
      patientName: 'Patient B',
      patientEmail: 'b@example.com',
      doctorId: d1ObjId,
      doctorUserId: operator1UserId,
      doctorName: 'Dr. Alpha Heart',
      departmentSlug: 'cardiology',
      slotStart: new Date('2026-12-05T09:00:00.000Z'),
      slotEnd: new Date('2026-12-05T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 1000,
      symptoms: 'Palpitations',
      status: 'confirmed',
      paymentStatus: 'paid',
    });

    const appt3 = await Appointment.create({
      patientId: 'p_3',
      patientName: 'Patient C',
      patientEmail: 'c@example.com',
      doctorId: d1ObjId,
      doctorUserId: operator1UserId,
      doctorName: 'Dr. Alpha Heart',
      departmentSlug: 'cardiology',
      slotStart: new Date('2026-12-06T09:00:00.000Z'),
      slotEnd: new Date('2026-12-06T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 1000,
      symptoms: 'Dizziness',
      status: 'cancelled',
      paymentStatus: 'failed',
    });

    const apptOtherDoc = await Appointment.create({
      patientId: 'p_4',
      patientName: 'Patient D',
      patientEmail: 'd@example.com',
      doctorId: d2ObjId,
      doctorUserId: operator2UserId,
      doctorName: 'Dr. Beta Neuro',
      departmentSlug: 'neurology',
      slotStart: new Date('2026-12-07T09:00:00.000Z'),
      slotEnd: new Date('2026-12-07T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 800,
      symptoms: 'Migraine',
      status: 'completed',
      paymentStatus: 'paid',
    });

    await Payment.create([
      {
        appointmentId: appt1._id,
        patientId: 'p_1',
        doctorId: d1ObjId,
        doctorName: 'Dr. Alpha Heart',
        stripeSessionId: 'cs_s7_1',
        amount: 1000,
        amountMinor: 100000,
        currency: 'bdt',
        status: 'paid',
        paidAt: new Date(),
      },
      {
        appointmentId: appt2._id,
        patientId: 'p_2',
        doctorId: d1ObjId,
        doctorName: 'Dr. Alpha Heart',
        stripeSessionId: 'cs_s7_2',
        amount: 1000,
        amountMinor: 100000,
        currency: 'bdt',
        status: 'paid',
        paidAt: new Date(),
      },
      {
        appointmentId: appt3._id,
        patientId: 'p_3',
        doctorId: d1ObjId,
        doctorName: 'Dr. Alpha Heart',
        stripeSessionId: 'cs_s7_3',
        amount: 1000,
        amountMinor: 100000,
        currency: 'bdt',
        status: 'failed',
      },
      {
        appointmentId: apptOtherDoc._id,
        patientId: 'p_4',
        doctorId: d2ObjId,
        doctorName: 'Dr. Beta Neuro',
        stripeSessionId: 'cs_s7_4',
        amount: 800,
        amountMinor: 80000,
        currency: 'bdt',
        status: 'paid',
        paidAt: new Date(),
      },
    ]);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces operator-only authorization on GET /api/analytics/operator', async () => {
    const unauth = await fetch(`${baseUrl}/api/analytics/operator`);
    expect(unauth.status).toBe(401);

    const patientRes = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: patientCookie },
    });
    expect(patientRes.status).toBe(403);
  });

  it('Computes paid-only revenue, monthly volume, rating, and operator isolation', async () => {
    const res1 = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operator1Cookie },
    });
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      data: {
        doctorId: string;
        totalRevenue: number;
        paidPayments: number;
        averageRating: number;
        reviewCount: number;
        monthlyAppointments: Array<{
          month: string;
          totalAppointments: number;
          completedAppointments: number;
          cancelledAppointments: number;
        }>;
      };
    };

    expect(json1.data.doctorId).toBe(doctor1Id);
    // Only the 2 paid appointments count (failed 1000 and doctor2's 800 excluded)
    expect(json1.data.totalRevenue).toBe(2000);
    expect(json1.data.paidPayments).toBe(2);
    expect(json1.data.averageRating).toBe(4.75);
    expect(json1.data.reviewCount).toBe(4);
    expect(json1.data.monthlyAppointments).toEqual([
      {
        month: '2026-11',
        totalAppointments: 1,
        completedAppointments: 1,
        cancelledAppointments: 0,
      },
      {
        month: '2026-12',
        totalAppointments: 2,
        completedAppointments: 0,
        cancelledAppointments: 1,
      },
    ]);

    // Empty analytics for Doctor 3 (no appointments/payments)
    const res3 = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operator3Cookie },
    });
    expect(res3.status).toBe(200);
    const json3 = (await res3.json()) as {
      data: {
        doctorId: string;
        totalRevenue: number;
        paidPayments: number;
        averageRating: number;
        monthlyAppointments: unknown[];
      };
    };
    expect(json3.data.doctorId).toBe(doctor3Id);
    expect(json3.data.totalRevenue).toBe(0);
    expect(json3.data.paidPayments).toBe(0);
    expect(json3.data.averageRating).toBe(0);
    expect(json3.data.monthlyAppointments).toEqual([]);
  });

  it('Supports combined doctor search filters, sorting, server-side pagination, and rejects invalid filters', async () => {
    // Combined filter: cardiology + Dhaka + fee 900..1600, sorted by fee-desc, limit=1 page=2
    const page1 = await fetch(
      `${baseUrl}/api/doctors?department=cardiology&location=Dhaka&minFee=900&maxFee=1600&sort=fee-desc&page=1&limit=1`,
    );
    expect(page1.status).toBe(200);
    const p1Json = (await page1.json()) as {
      data: {
        items: Array<{ fullName: string; consultationFee: number }>;
        pagination: { total: number; page: number; limit: number; totalPages: number };
      };
    };
    expect(p1Json.data.pagination).toEqual({
      total: 2,
      page: 1,
      limit: 1,
      totalPages: 2,
    });
    expect(p1Json.data.items[0].fullName).toBe('Dr. Gamma Heart');

    const page2 = await fetch(
      `${baseUrl}/api/doctors?department=cardiology&location=Dhaka&minFee=900&maxFee=1600&sort=fee-desc&page=2&limit=1`,
    );
    const p2Json = (await page2.json()) as {
      data: { items: Array<{ fullName: string }> };
    };
    expect(p2Json.data.items[0].fullName).toBe('Dr. Alpha Heart');

    // Invalid minFee > maxFee
    const invalidRange = await fetch(`${baseUrl}/api/doctors?minFee=2000&maxFee=500`);
    expect(invalidRange.status).toBe(400);

    // Invalid limit > 50
    const invalidLimit = await fetch(`${baseUrl}/api/doctors?limit=100`);
    expect(invalidLimit.status).toBe(400);
  });
});
