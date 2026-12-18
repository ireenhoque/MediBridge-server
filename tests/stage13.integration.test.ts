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
import { formatBDT, formatBDTForPdf } from '../src/utils/currency.js';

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

describe('Stage 13.5 — Analytics Enhancement & BDT Standardization', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let adminCookie = '';
  let patientCookie = '';
  let patient2UserId = '';
  let operator1Cookie = '';
  let operator3Cookie = '';
  let doctor1Id = '';
  let doctor2Id = '';
  let doctor3Id = '';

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
    await DoctorProfile.syncIndexes();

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
      name: 'Stage13 Admin',
      email: 'admin13@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin13@medibridge.demo', password: 'AdminPassword1' }),
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = extractCookieHeader(adminLogin);

    const register = async (
      name: string,
      email: string,
      password: string,
      role: 'patient' | 'operator',
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password, role }),
      });
      expect(res.status).toBe(200);
      const cookie = extractCookieHeader(res);
      const me = await fetch(`${baseUrl}/api/users/me`, { headers: { Cookie: cookie } });
      const json = (await me.json()) as { data: { id: string } };
      return { cookie, userId: json.data.id };
    };

    const patient1 = await register(
      'Patient Thirteen One',
      'patient1_s13@medibridge.demo',
      'PatientPassword1',
      'patient',
    );
    patientCookie = patient1.cookie;

    const patient2 = await register(
      'Patient Thirteen Two',
      'patient2_s13@medibridge.demo',
      'PatientPassword1',
      'patient',
    );
    patient2UserId = patient2.userId;

    const op1 = await register(
      'Dr. Dhaka One',
      'doc1_s13@medibridge.demo',
      'DoctorPassword1',
      'operator',
    );
    operator1Cookie = op1.cookie;

    const op2 = await register(
      'Dr. Dhaka Two',
      'doc2_s13@medibridge.demo',
      'DoctorPassword1',
      'operator',
    );

    const op3 = await register(
      'Dr. Dhaka Three',
      'doc3_s13@medibridge.demo',
      'DoctorPassword1',
      'operator',
    );
    operator3Cookie = op3.cookie;

    const baseDoctor = {
      departmentSlug: 'cardiology',
      specialty: 'Cardiology',
      qualifications: 'MBBS, MD',
      experienceYears: 10,
      location: 'Dhaka',
      clinicName: 'Dhaka Heart Centre',
      bio: 'Consultant cardiologist for analytics tests.',
      languages: ['English'],
      consultationType: 'both' as const,
      isActive: true,
    };

    const doc1 = await DoctorProfile.create({
      ...baseDoctor,
      userId: op1.userId,
      fullName: 'Dr. Dhaka One',
      registrationNumber: 'BMDC-1301',
      consultationFee: 1200,
      verificationStatus: 'verified',
      averageRating: 4.5,
      reviewCount: 10,
    });
    const doc2 = await DoctorProfile.create({
      ...baseDoctor,
      userId: op2.userId,
      fullName: 'Dr. Dhaka Two',
      registrationNumber: 'BMDC-1302',
      consultationFee: 500,
      verificationStatus: 'pending',
    });
    const doc3 = await DoctorProfile.create({
      ...baseDoctor,
      userId: op3.userId,
      fullName: 'Dr. Dhaka Three',
      registrationNumber: 'BMDC-1303',
      consultationFee: 700,
      verificationStatus: 'rejected',
    });

    doctor1Id = String(doc1._id);
    doctor2Id = String(doc2._id);
    doctor3Id = String(doc3._id);

    const baseAppointment = {
      patientId: patient1.userId,
      patientName: 'Patient Thirteen One',
      patientEmail: 'patient1_s13@medibridge.demo',
      departmentSlug: 'cardiology',
      consultationType: 'online' as const,
      consultationFee: 1200,
      symptoms: 'Cardiology follow-up.',
      paymentStatus: 'paid' as const,
    };

    const appt1 = await Appointment.create({
      ...baseAppointment,
      doctorId: doc1._id,
      doctorUserId: op1.userId,
      doctorName: 'Dr. Dhaka One',
      // 2026-12-01 01:00 in Asia/Dhaka
      slotStart: new Date('2026-11-30T19:00:00.000Z'),
      slotEnd: new Date('2026-11-30T19:30:00.000Z'),
      status: 'completed',
    });

    const appt2 = await Appointment.create({
      ...baseAppointment,
      doctorId: doc1._id,
      doctorUserId: op1.userId,
      doctorName: 'Dr. Dhaka One',
      consultationFee: 800,
      // 2026-11-30 23:00 in Asia/Dhaka
      slotStart: new Date('2026-11-30T17:00:00.000Z'),
      slotEnd: new Date('2026-11-30T17:30:00.000Z'),
      status: 'completed',
    });

    const appt3 = await Appointment.create({
      ...baseAppointment,
      patientId: patient2.userId,
      patientName: 'Patient Thirteen Two',
      patientEmail: 'patient2_s13@medibridge.demo',
      doctorId: doc2._id,
      doctorUserId: op2.userId,
      doctorName: 'Dr. Dhaka Two',
      consultationFee: 500,
      slotStart: new Date('2026-12-10T10:00:00.000Z'),
      slotEnd: new Date('2026-12-10T10:30:00.000Z'),
      status: 'confirmed',
    });

    const appt4 = await Appointment.create({
      ...baseAppointment,
      doctorId: doc1._id,
      doctorUserId: op1.userId,
      doctorName: 'Dr. Dhaka One',
      slotStart: new Date('2026-12-05T09:00:00.000Z'),
      slotEnd: new Date('2026-12-05T09:30:00.000Z'),
      status: 'pending',
      paymentStatus: 'failed',
    });

    const appt5 = await Appointment.create({
      ...baseAppointment,
      doctorId: doc1._id,
      doctorUserId: op1.userId,
      doctorName: 'Dr. Dhaka One',
      slotStart: new Date('2026-12-06T09:00:00.000Z'),
      slotEnd: new Date('2026-12-06T09:30:00.000Z'),
      status: 'confirmed',
      paymentStatus: 'pending',
    });

    const appt6 = await Appointment.create({
      ...baseAppointment,
      patientId: patient2.userId,
      patientName: 'Patient Thirteen Two',
      patientEmail: 'patient2_s13@medibridge.demo',
      doctorId: doc2._id,
      doctorUserId: op2.userId,
      doctorName: 'Dr. Dhaka Two',
      consultationFee: 400,
      slotStart: new Date('2026-12-11T09:00:00.000Z'),
      slotEnd: new Date('2026-12-11T09:30:00.000Z'),
      status: 'cancelled',
      paymentStatus: 'failed',
    });

    const basePayment = {
      patientId: patient1.userId,
      currency: 'bdt',
      status: 'paid' as const,
    };

    await Payment.create([
      {
        ...basePayment,
        appointmentId: appt1._id,
        doctorId: new Types.ObjectId(doctor1Id),
        doctorName: 'Dr. Dhaka One',
        stripeSessionId: 'cs_s13_1',
        amount: 1200,
        amountMinor: 120000,
        // 2026-12-01 01:00 in Asia/Dhaka
        paidAt: new Date('2026-11-30T19:00:00.000Z'),
      },
      {
        ...basePayment,
        appointmentId: appt2._id,
        doctorId: new Types.ObjectId(doctor1Id),
        doctorName: 'Dr. Dhaka One',
        stripeSessionId: 'cs_s13_2',
        amount: 800,
        amountMinor: 80000,
        // 2026-11-30 23:00 in Asia/Dhaka
        paidAt: new Date('2026-11-30T17:00:00.000Z'),
      },
      {
        ...basePayment,
        appointmentId: appt3._id,
        patientId: patient2UserId,
        doctorId: new Types.ObjectId(doctor2Id),
        doctorName: 'Dr. Dhaka Two',
        stripeSessionId: 'cs_s13_3',
        amount: 500,
        amountMinor: 50000,
        paidAt: new Date('2026-12-10T10:00:00.000Z'),
      },
      {
        ...basePayment,
        appointmentId: appt4._id,
        doctorId: new Types.ObjectId(doctor1Id),
        doctorName: 'Dr. Dhaka One',
        stripeSessionId: 'cs_s13_4',
        amount: 999,
        amountMinor: 99900,
        status: 'failed',
      },
      {
        ...basePayment,
        appointmentId: appt5._id,
        doctorId: new Types.ObjectId(doctor1Id),
        doctorName: 'Dr. Dhaka One',
        stripeSessionId: 'cs_s13_5',
        amount: 700,
        amountMinor: 70000,
        status: 'pending',
      },
      {
        ...basePayment,
        appointmentId: appt6._id,
        patientId: patient2UserId,
        doctorId: new Types.ObjectId(doctor2Id),
        doctorName: 'Dr. Dhaka Two',
        stripeSessionId: 'cs_s13_6',
        amount: 400,
        amountMinor: 40000,
        status: 'cancelled',
      },
    ]);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Formats BDT amounts consistently for UI and PDF-safe invoice output', () => {
    expect(formatBDT(1000)).toBe('৳1,000');
    expect(formatBDT(1500)).toBe('৳1,500');
    expect(formatBDT(500)).toBe('৳500');
    expect(formatBDT(0)).toBe('৳0');
    expect(formatBDTForPdf(1500)).toBe('BDT 1,500.00');
  });

  it('Restricts admin analytics to admin users', async () => {
    const unauth = await fetch(`${baseUrl}/api/analytics/admin`);
    expect(unauth.status).toBe(401);

    const patientRes = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: patientCookie },
    });
    expect(patientRes.status).toBe(403);

    const operatorRes = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: operator1Cookie },
    });
    expect(operatorRes.status).toBe(403);

    const adminRes = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminRes.status).toBe(200);
  });

  it('Computes paid-only operator revenue and monthly stats using Asia/Dhaka', async () => {
    const res = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operator1Cookie },
    });
    expect(res.status).toBe(200);

    const json = (await res.json()) as {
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
        monthlyRevenue: Array<{
          month: string;
          revenue: number;
          paidPayments: number;
        }>;
      };
    };

    expect(json.data.doctorId).toBe(doctor1Id);
    expect(json.data.totalRevenue).toBe(2000);
    expect(json.data.paidPayments).toBe(2);
    expect(json.data.averageRating).toBe(4.5);
    expect(json.data.reviewCount).toBe(10);

    expect(json.data.monthlyRevenue).toEqual([
      { month: '2026-11', revenue: 800, paidPayments: 1 },
      { month: '2026-12', revenue: 1200, paidPayments: 1 },
    ]);

    expect(json.data.monthlyAppointments).toEqual([
      {
        month: '2026-11',
        totalAppointments: 1,
        completedAppointments: 1,
        cancelledAppointments: 0,
      },
      {
        month: '2026-12',
        totalAppointments: 3,
        completedAppointments: 1,
        cancelledAppointments: 0,
      },
    ]);
  });

  it('Returns empty operator analytics for a doctor without paid payments or appointments', async () => {
    const res = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operator3Cookie },
    });
    expect(res.status).toBe(200);

    const json = (await res.json()) as {
      data: {
        doctorId: string;
        totalRevenue: number;
        paidPayments: number;
        averageRating: number;
        reviewCount: number;
        monthlyAppointments: unknown[];
        monthlyRevenue: unknown[];
      };
    };

    expect(json.data.doctorId).toBe(doctor3Id);
    expect(json.data.totalRevenue).toBe(0);
    expect(json.data.paidPayments).toBe(0);
    expect(json.data.averageRating).toBe(0);
    expect(json.data.reviewCount).toBe(0);
    expect(json.data.monthlyAppointments).toEqual([]);
    expect(json.data.monthlyRevenue).toEqual([]);
  });

  it('Aggregates admin financial, appointment, doctor, and patient analytics without double-counting', async () => {
    const res = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);

    const json = (await res.json()) as {
      data: {
        financial: {
          totalCollected: number;
          successfulPayments: number;
          currentMonth: string;
          currentMonthCollected: number;
          monthlyRevenue: Array<{
            month: string;
            revenue: number;
            paidPayments: number;
          }>;
        };
        appointments: {
          total: number;
          pending: number;
          confirmed: number;
          completed: number;
          cancelled: number;
          rejected: number;
        };
        doctors: {
          total: number;
          verified: number;
          pending: number;
          rejected: number;
        };
        patients: { total: number };
      };
    };

    expect(json.data.financial.totalCollected).toBe(2500);
    expect(json.data.financial.successfulPayments).toBe(3);
    expect(json.data.financial.monthlyRevenue).toEqual([
      { month: '2026-11', revenue: 800, paidPayments: 1 },
      { month: '2026-12', revenue: 1700, paidPayments: 2 },
    ]);
    expect(json.data.financial.currentMonth).toMatch(/^\d{4}-\d{2}$/);
    const expectedCurrentMonth =
      json.data.financial.monthlyRevenue.find(
        (item) => item.month === json.data.financial.currentMonth,
      )?.revenue ?? 0;
    expect(json.data.financial.currentMonthCollected).toBe(expectedCurrentMonth);

    expect(json.data.appointments).toEqual({
      total: 6,
      pending: 1,
      confirmed: 2,
      completed: 2,
      cancelled: 1,
      rejected: 0,
    });
    expect(json.data.doctors).toEqual({
      total: 3,
      verified: 1,
      pending: 1,
      rejected: 1,
    });
    expect(json.data.patients).toEqual({ total: 2 });
  });

  it('Handles empty admin analytics datasets gracefully', async () => {
    await Payment.deleteMany({});
    await Appointment.deleteMany({});
    await DoctorProfile.deleteMany({});
    await db.collection('user').deleteMany({ role: 'patient' });

    const res = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);

    const json = (await res.json()) as {
      data: {
        financial: {
          totalCollected: number;
          successfulPayments: number;
          currentMonth: string;
          currentMonthCollected: number;
          monthlyRevenue: unknown[];
        };
        appointments: Record<string, number>;
        doctors: Record<string, number>;
        patients: { total: number };
      };
    };

    expect(json.data.financial.totalCollected).toBe(0);
    expect(json.data.financial.successfulPayments).toBe(0);
    expect(json.data.financial.currentMonth).toMatch(/^\d{4}-\d{2}$/);
    expect(json.data.financial.currentMonthCollected).toBe(0);
    expect(json.data.financial.monthlyRevenue).toEqual([]);
    expect(json.data.appointments).toEqual({
      total: 0,
      pending: 0,
      confirmed: 0,
      completed: 0,
      cancelled: 0,
      rejected: 0,
    });
    expect(json.data.doctors).toEqual({
      total: 0,
      verified: 0,
      pending: 0,
      rejected: 0,
    });
    expect(json.data.patients).toEqual({ total: 0 });
  });
});
