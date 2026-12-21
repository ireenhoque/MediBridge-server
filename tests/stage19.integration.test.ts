import 'dotenv/config';
import type { Server } from 'node:http';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment } from '../src/modules/appointments/appointment.model.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { Payment } from '../src/modules/payments/payment.model.js';
import { Review } from '../src/modules/reviews/review.model.js';
import { SupportTicket } from '../src/modules/support/supportTicket.model.js';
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

describe('Stage 19 - Support Tickets, Public Metrics, Operator Analytics & Doctor Search', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let operatorCookie = '';
  let doctor1Id = '';

  beforeAll(async () => {
    const uri = getSafeTestUri();
    const conn = await connectDatabase(uri);
    db = conn.db;

    for (const col of ['user', 'session', 'account', 'verification']) {
      await db.collection(col).deleteMany({});
    }
    await Department.deleteMany({});
    await DoctorProfile.deleteMany({});
    await Appointment.deleteMany({});
    await Payment.deleteMany({});
    await Review.deleteMany({});
    await SupportTicket.deleteMany({});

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

    const adminEmail = 'admin19@medibridge.demo';
    const adminPassword = 'AdminPassword1';
    await seedAdmin({
      name: 'Stage19 Admin',
      email: adminEmail,
      password: adminPassword,
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    const adminCookie = extractCookieHeader(adminLogin);

    const opRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. Stage Nineteen',
        email: 'op19@medibridge.demo',
        password: 'Password123!',
        role: 'operator',
      }),
    });
    const opJson = (await opRes.json()) as { user: { id: string } };
    operatorCookie = extractCookieHeader(opRes);

    const createDoctor = async (
      cookie: string,
      payload: Record<string, unknown>,
      verify = true,
    ): Promise<string> => {
      const putRes = await fetch(`${baseUrl}/api/doctors/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(payload),
      });
      const putJson = (await putRes.json()) as { data: { _id: string } };
      const id = putJson.data._id;
      if (verify) {
        await fetch(`${baseUrl}/api/admin/doctors/${id}/verify`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ verificationStatus: 'verified' }),
        });
      }
      return id;
    };

    doctor1Id = await createDoctor(operatorCookie, {
      fullName: 'Dr. Nadia Cardiology',
      departmentSlug: 'cardiology',
      specialty: 'Interventional Cardiology',
      qualifications: 'MBBS, MD',
      experienceYears: 11,
      registrationNumber: 'BMDC-19001',
      consultationFee: 1200,
      location: 'Dhaka',
      clinicName: 'Metro Heart',
      bio: 'Cardiology specialist.',
      languages: ['English', 'Bengali'],
      consultationType: 'both',
    });

    // Seed two additional verified doctors directly for search/pagination testing
    await DoctorProfile.create([
      {
        userId: 'u19_2',
        fullName: 'Dr. Arif Cardiology',
        departmentSlug: 'cardiology',
        specialty: 'Preventive Cardiology',
        qualifications: 'MBBS, FCPS',
        experienceYears: 8,
        registrationNumber: 'BMDC-19002',
        consultationFee: 900,
        location: 'Dhaka',
        clinicName: 'Dhaka Heart Clinic',
        bio: 'Preventive heart care.',
        languages: ['English'],
        consultationType: 'online',
        verificationStatus: 'verified',
        isActive: true,
        averageRating: 4.5,
        reviewCount: 2,
      },
      {
        userId: 'u19_3',
        fullName: 'Dr. Tariq Neurology',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        qualifications: 'MBBS, MD',
        experienceYears: 9,
        registrationNumber: 'BMDC-19003',
        consultationFee: 1100,
        location: 'Chattogram',
        clinicName: 'Bayview Neuro',
        bio: 'Neurology care.',
        languages: ['English'],
        consultationType: 'in-person',
        verificationStatus: 'verified',
        isActive: true,
        averageRating: 4.8,
        reviewCount: 3,
      },
    ]);

    await DoctorProfile.updateOne(
      { _id: doctor1Id },
      { $set: { averageRating: 4.9, reviewCount: 5 } },
    );

    const appt1 = await Appointment.create({
      patientId: 'p19_1',
      patientName: 'Patient One',
      patientEmail: 'p19_1@example.com',
      doctorId: new Types.ObjectId(doctor1Id),
      doctorUserId: opJson.user.id,
      doctorName: 'Dr. Nadia Cardiology',
      departmentSlug: 'cardiology',
      slotStart: new Date('2026-10-12T09:00:00.000Z'),
      slotEnd: new Date('2026-10-12T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 1200,
      symptoms: 'Chest tightness',
      status: 'completed',
      paymentStatus: 'paid',
    });

    await Payment.create({
      appointmentId: appt1._id,
      patientId: 'p19_1',
      doctorId: new Types.ObjectId(doctor1Id),
      doctorName: 'Dr. Nadia Cardiology',
      stripeSessionId: 'cs_s19_1',
      amount: 1200,
      amountMinor: 120000,
      currency: 'bdt',
      status: 'paid',
      paidAt: new Date('2026-10-12T08:00:00.000Z'),
    });

    await Review.create({
      appointmentId: appt1._id,
      patientId: 'p19_1',
      patientName: 'Patient One',
      doctorId: new Types.ObjectId(doctor1Id),
      rating: 5,
      comment: 'Very clear consultation.',
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Persists valid support tickets in MongoDB and rejects invalid payloads', async () => {
    const invalidRes = await fetch(`${baseUrl}/api/support/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'A',
        email: 'not-an-email',
        subject: 'Hi',
        message: 'Too short',
      }),
    });
    expect(invalidRes.status).toBe(400);
    const invalidJson = (await invalidRes.json()) as {
      success: boolean;
      errors?: Record<string, string[]>;
    };
    expect(invalidJson.success).toBe(false);
    expect(invalidJson.errors).toBeDefined();

    const validRes = await fetch(`${baseUrl}/api/support/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Patient',
        email: 'patient19@example.com',
        subject: 'Appointment scheduling question',
        message: 'I would like to know how to reschedule a confirmed consultation.',
      }),
    });
    expect(validRes.status).toBe(201);
    const validJson = (await validRes.json()) as {
      success: boolean;
      message: string;
      data: {
        ticketId: string;
        name: string;
        email: string;
        subject: string;
        status: string;
        createdAt: string;
      };
    };
    expect(validJson.success).toBe(true);
    expect(typeof validJson.message).toBe('string');
    expect(validJson.data).toMatchObject({
      name: 'Test Patient',
      email: 'patient19@example.com',
      subject: 'Appointment scheduling question',
      status: 'open',
    });
    expect(typeof validJson.data.ticketId).toBe('string');
    expect(Number.isNaN(Date.parse(validJson.data.createdAt))).toBe(false);

    const stored = await SupportTicket.findById(validJson.data.ticketId).lean();
    expect(stored).not.toBeNull();
    expect(stored?.subject).toBe('Appointment scheduling question');
  });

  it('Returns genuine database-backed counts from GET /api/analytics/public', async () => {
    const res = await fetch(`${baseUrl}/api/analytics/public`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      data: {
        verifiedSpecialists: number;
        activeDepartments: number;
        completedConsultations: number;
        totalReviews: number;
      };
    };
    expect(json.success).toBe(true);
    expect(json.data.verifiedSpecialists).toBe(3);
    expect(json.data.activeDepartments).toBeGreaterThanOrEqual(6);
    expect(json.data.completedConsultations).toBe(1);
    expect(json.data.totalReviews).toBe(1);
  });

  it('Computes consolidated operator revenue, monthly volume, and ratings via GET /api/analytics/operator', async () => {
    const res = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operatorCookie },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      success: boolean;
      data: {
        doctorId: string;
        totalRevenue: number;
        paidPayments: number;
        averageRating: number;
        reviewCount: number;
        monthlyAppointments: Array<{ month: string; totalAppointments: number }>;
        monthlyRevenue: Array<{ month: string; revenue: number; paidPayments: number }>;
      };
    };
    expect(json.success).toBe(true);
    expect(json.data.doctorId).toBe(doctor1Id);
    expect(json.data.totalRevenue).toBe(1200);
    expect(json.data.paidPayments).toBe(1);
    expect(json.data.averageRating).toBe(4.9);
    expect(json.data.reviewCount).toBe(5);
    expect(json.data.monthlyRevenue).toEqual([
      { month: '2026-10', revenue: 1200, paidPayments: 1 },
    ]);
    expect(json.data.monthlyAppointments.length).toBe(1);
  });

  it('Handles combined doctor filters, empty numeric query params, sorting, and pagination', async () => {
    // Combined filter + empty string params should not coerce to 0
    const res = await fetch(
      `${baseUrl}/api/doctors?department=cardiology&location=Dhaka&minFee=&maxFee=&sort=fee-asc&page=1&limit=1`,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: {
        items: Array<{ fullName: string; consultationFee: number }>;
        pagination: { total: number; page: number; limit: number; totalPages: number };
      };
    };
    expect(json.data.pagination).toEqual({
      total: 2,
      page: 1,
      limit: 1,
      totalPages: 2,
    });
    expect(json.data.items[0].fullName).toBe('Dr. Arif Cardiology');

    const page2 = await fetch(
      `${baseUrl}/api/doctors?department=cardiology&location=Dhaka&sort=fee-asc&page=2&limit=1`,
    );
    expect(page2.status).toBe(200);
    const page2Json = (await page2.json()) as {
      data: { items: Array<{ fullName: string }> };
    };
    expect(page2Json.data.items[0].fullName).toBe('Dr. Nadia Cardiology');

    // Invalid numeric minFee should return 400
    const badFee = await fetch(`${baseUrl}/api/doctors?minFee=invalid`);
    expect(badFee.status).toBe(400);
  });

  it('Enforces endpoint-specific rate limiting (429) on POST /api/support/tickets', async () => {
    const payload = {
      name: 'Rate Limit User',
      email: 'ratelimit@example.com',
      subject: 'Rate limit check',
      message: 'Testing endpoint-specific rate limiting on support tickets.',
    };

    // 1 valid submission was already counted earlier in this suite (limit = 10 per 15 min)
    for (let i = 0; i < 9; i++) {
      const res = await fetch(`${baseUrl}/api/support/tickets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(201);
    }

    // 11th valid submission from the same IP should be rate-limited (429)
    const blockedRes = await fetch(`${baseUrl}/api/support/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(blockedRes.status).toBe(429);

    // Spoofing X-Forwarded-For outside Vercel must not bypass the IP rate limit
    const spoofedRes = await fetch(`${baseUrl}/api/support/tickets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.99',
      },
      body: JSON.stringify(payload),
    });
    expect(spoofedRes.status).toBe(429);
  });
});
