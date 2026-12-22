import 'dotenv/config';
import type { Server } from 'node:http';
import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment } from '../src/modules/appointments/appointment.model.js';
import { DoctorAvailability } from '../src/modules/availability/availability.model.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { Payment } from '../src/modules/payments/payment.model.js';
import { AccountStatusAudit } from '../src/modules/users/accountStatusAudit.model.js';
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

function getFutureDateStr(daysAhead = 3): string {
  const d = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

describe('Stage 20 - Admin Account Suspension and Reactivation', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let adminId = '';
  let adminCookie = '';
  let patientId = '';
  let patientCookie = '';
  let patient2Cookie = '';
  let doctorUserId = '';
  let doctorCookie = '';
  let doctorProfileId = '';
  let existingAppointmentId = '';
  let existingPaymentId = '';

  const patientEmail = 'patient20@medibridge.demo';
  const patientPassword = 'PatientPassword1';
  const doctorEmail = 'doctor20@medibridge.demo';
  const doctorPassword = 'DoctorPassword1';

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
    await AccountStatusAudit.deleteMany({});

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

    const adminEmail = 'admin20@medibridge.demo';
    const adminPassword = 'AdminPassword1';
    await seedAdmin({
      name: 'Stage20 Admin',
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
    const adminLoginJson = (await adminLogin.json()) as { user: { id: string } };
    adminId = adminLoginJson.user.id;
    adminCookie = extractCookieHeader(adminLogin);

    // Register Patient 1 & Patient 2
    const p1Res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient Twenty',
        email: patientEmail,
        password: patientPassword,
        role: 'patient',
      }),
    });
    const p1Json = (await p1Res.json()) as { user: { id: string } };
    patientId = p1Json.user.id;
    patientCookie = extractCookieHeader(p1Res);

    const p2Res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient Booking Observer',
        email: 'patient20_2@medibridge.demo',
        password: patientPassword,
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2Res);

    // Register Doctor & verify
    const docRes = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. Twenty',
        email: doctorEmail,
        password: doctorPassword,
        role: 'operator',
      }),
    });
    const docJson = (await docRes.json()) as { user: { id: string } };
    doctorUserId = docJson.user.id;
    doctorCookie = extractCookieHeader(docRes);

    const profileRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: doctorCookie },
      body: JSON.stringify({
        fullName: 'Dr. Twenty Specialist',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 10,
        registrationNumber: 'BMDC-20001',
        consultationFee: 1000,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
        bio: 'Cardiology specialist.',
        languages: ['English'],
        consultationType: 'both',
      }),
    });
    const profileJson = (await profileRes.json()) as { data: { _id: string } };
    doctorProfileId = profileJson.data._id;

    await fetch(`${baseUrl}/api/admin/doctors/${doctorProfileId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });

    // Configure availability for all 7 days
    await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: doctorCookie },
      body: JSON.stringify({
        timezone: 'Asia/Dhaka',
        weeklySchedule: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          isWorking: true,
          startTime: '09:00',
          endTime: '17:00',
          breaks: [],
        })),
      }),
    });

    // Seed an existing completed appointment (with prescription) and paid payment
    const appt = await Appointment.create({
      patientId,
      patientName: 'Patient Twenty',
      patientEmail,
      doctorId: new Types.ObjectId(doctorProfileId),
      doctorUserId,
      doctorName: 'Dr. Twenty Specialist',
      departmentSlug: 'cardiology',
      slotStart: new Date('2026-10-01T09:00:00.000Z'),
      slotEnd: new Date('2026-10-01T09:30:00.000Z'),
      consultationType: 'online',
      consultationFee: 1000,
      symptoms: 'Routine check',
      status: 'completed',
      paymentStatus: 'paid',
      prescription: {
        medications: 'Amlodipine 5mg',
        instructions: 'Take once daily after breakfast.',
        issuedAt: new Date('2026-10-01T09:30:00.000Z'),
      },
      consultationNotes: 'Blood pressure stable.',
    });
    existingAppointmentId = String(appt._id);

    const payment = await Payment.create({
      appointmentId: appt._id,
      patientId,
      doctorId: new Types.ObjectId(doctorProfileId),
      doctorName: 'Dr. Twenty Specialist',
      stripeSessionId: 'cs_stage20_existing',
      amount: 1000,
      amountMinor: 100000,
      currency: 'bdt',
      status: 'paid',
      paidAt: new Date('2026-10-01T08:00:00.000Z'),
    });
    existingPaymentId = String(payment._id);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces admin-only authorization and prevents self-service or invalid status updates', async () => {
    const unauth = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(unauth.status).toBe(401);

    const patientTry = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: patientCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(patientTry.status).toBe(403);

    const operatorTry = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: doctorCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(operatorTry.status).toBe(403);

    // Self-service accountStatus update via Better Auth must be blocked
    const selfUpdate = await fetch(`${baseUrl}/api/auth/update-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patientCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(selfUpdate.status).toBe(403);

    // Invalid payload & nonexistent user
    const invalidBody = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'deleted' }),
    });
    expect(invalidBody.status).toBe(400);

    const notFound = await fetch(`${baseUrl}/api/users/admin/nonexistent_user_20/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(notFound.status).toBe(404);
  });

  it('Prevents Admin from suspending their own account or the last active administrator', async () => {
    const selfSuspend = await fetch(`${baseUrl}/api/users/admin/${adminId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(selfSuspend.status).toBe(400);

    // Even if another admin tried to suspend the only active admin, it must be blocked
    const secondAdminInsert = await db.collection('user').insertOne({
      id: 'admin20_second',
      name: 'Second Admin',
      email: 'admin20_2@medibridge.demo',
      role: 'admin',
      verificationStatus: 'none',
      accountStatus: 'active',
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(secondAdminInsert.acknowledged).toBe(true);

    // Admin accounts are unsupported for suspension via this endpoint
    const suspendOtherAdmin = await fetch(`${baseUrl}/api/users/admin/admin20_second/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(suspendOtherAdmin.status).toBe(400);
  });

  it('Suspends and reactivates a Patient: revokes existing sessions, blocks sign-in, restores access, and preserves records', async () => {
    // Active patient can access protected route
    const beforeSuspend = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patientCookie },
    });
    expect(beforeSuspend.status).toBe(200);

    // Suspend patient
    const suspendRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(suspendRes.status).toBe(200);
    const suspendJson = (await suspendRes.json()) as {
      data: { accountStatus: string; role: string };
    };
    expect(suspendJson.data.accountStatus).toBe('suspended');
    expect(suspendJson.data.role).toBe('patient');

    // Existing session is rejected on protected routes
    const afterSuspend = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patientCookie },
    });
    expect([401, 403]).toContain(afterSuspend.status);

    // Better Auth get-session no longer returns a valid session
    const sessionCheck = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: patientCookie },
    });
    const sessionJson = (await sessionCheck.json()) as unknown;
    expect(sessionJson).toBeNull();

    // Suspended patient cannot establish a new session
    const blockedLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(blockedLogin.ok).toBe(false);

    // Reactivate patient
    const reactivateRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(reactivateRes.status).toBe(200);
    const reactivateJson = (await reactivateRes.json()) as {
      data: { accountStatus: string };
    };
    expect(reactivateJson.data.accountStatus).toBe('active');

    // Reactivated patient can sign in again
    const relogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(relogin.status).toBe(200);
    const newPatientCookie = extractCookieHeader(relogin);
    const meAfter = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: newPatientCookie },
    });
    expect(meAfter.status).toBe(200);

    // Audit records exist
    const audits = await AccountStatusAudit.find({ targetUserId: patientId })
      .sort({ createdAt: 1 })
      .lean();
    expect(audits.map((a) => a.action)).toEqual(['suspend', 'reactivate']);
  });

  it('Suspends and reactivates a Doctor: blocks bookings and hides profile while preserving verification, availability, and records', async () => {
    const futureDate = getFutureDateStr(3);
    const slotsBefore = await fetch(
      `${baseUrl}/api/slots/doctor/${doctorProfileId}?date=${futureDate}`,
    );
    expect(slotsBefore.status).toBe(200);
    const slotsBeforeJson = (await slotsBefore.json()) as {
      data: { slots: Array<{ startTime: string }> };
    };
    expect(slotsBeforeJson.data.slots.length).toBeGreaterThan(0);
    const targetSlotStart = slotsBeforeJson.data.slots[0].startTime;

    // Suspend doctor
    const suspendRes = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'suspended' }),
    });
    expect(suspendRes.status).toBe(200);
    const suspendJson = (await suspendRes.json()) as {
      data: { accountStatus: string; verificationStatus: string };
    };
    expect(suspendJson.data.accountStatus).toBe('suspended');
    expect(suspendJson.data.verificationStatus).toBe('verified');

    // Doctor's existing session is rejected and new login is blocked
    const docMeBlocked = await fetch(`${baseUrl}/api/doctors/me`, {
      headers: { Cookie: doctorCookie },
    });
    expect([401, 403]).toContain(docMeBlocked.status);

    const docLoginBlocked = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: doctorEmail, password: doctorPassword }),
    });
    expect(docLoginBlocked.ok).toBe(false);

    // Doctor is excluded from public listing, public detail, public slots, and booking
    const publicSearch = await fetch(`${baseUrl}/api/doctors?department=cardiology`);
    const publicSearchJson = (await publicSearch.json()) as {
      data: { items: Array<{ _id: string }> };
    };
    expect(publicSearchJson.data.items.some((d) => d._id === doctorProfileId)).toBe(false);

    const publicDetail = await fetch(`${baseUrl}/api/doctors/${doctorProfileId}`);
    expect(publicDetail.status).toBe(404);

    const publicSlots = await fetch(
      `${baseUrl}/api/slots/doctor/${doctorProfileId}?date=${futureDate}`,
    );
    expect(publicSlots.status).toBe(404);

    const bookingBlocked = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
      body: JSON.stringify({
        doctorId: doctorProfileId,
        slotStart: targetSlotStart,
        consultationType: 'online',
        symptoms: 'Follow-up checkup',
        contactPhone: '01700000000',
      }),
    });
    expect(bookingBlocked.status).toBe(404);

    // Verification status & availability remain preserved
    const storedProfile = await DoctorProfile.findById(doctorProfileId).lean();
    expect(storedProfile?.verificationStatus).toBe('verified');
    expect(storedProfile?.isActive).toBe(true);
    const storedAvailability = await DoctorAvailability.findOne({
      doctorId: new Types.ObjectId(doctorProfileId),
    }).lean();
    expect(storedAvailability).not.toBeNull();

    // Reactivate doctor
    const reactivateRes = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(reactivateRes.status).toBe(200);

    // Doctor can sign in again and is eligible for bookings again (still verified)
    const docRelogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: doctorEmail, password: doctorPassword }),
    });
    expect(docRelogin.status).toBe(200);

    const slotsAfter = await fetch(
      `${baseUrl}/api/slots/doctor/${doctorProfileId}?date=${futureDate}`,
    );
    expect(slotsAfter.status).toBe(200);

    const bookingAllowed = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
      body: JSON.stringify({
        doctorId: doctorProfileId,
        slotStart: targetSlotStart,
        consultationType: 'online',
        symptoms: 'Follow-up checkup',
        contactPhone: '01700000000',
      }),
    });
    expect(bookingAllowed.status).toBe(201);

    // Existing appointment, prescription, and payment records remain intact
    const intactAppt = await Appointment.findById(existingAppointmentId).lean();
    expect(intactAppt?.prescription?.medications).toBe('Amlodipine 5mg');
    expect(intactAppt?.status).toBe('completed');
    const intactPayment = await Payment.findById(existingPaymentId).lean();
    expect(intactPayment?.status).toBe('paid');
    expect(intactPayment?.amount).toBe(1000);
  });

  it('Prevents concurrent status updates from creating duplicate audit history and returns 409 Conflict', async () => {
    const initialAuditCount = await AccountStatusAudit.countDocuments({
      targetUserId: doctorUserId,
    });

    // Synchronize two concurrent suspend requests so both read `active` before either writes
    const realCollection = db.collection.bind(db);
    const userCol = realCollection('user');
    const realFindOne = userCol.findOne.bind(userCol);
    let targetFindCalls = 0;
    let releaseSecondRead!: () => void;
    const bothReadPromise = new Promise<void>((resolve) => {
      let waiting = 0;
      releaseSecondRead = () => {
        waiting += 1;
        if (waiting === 2) {
          resolve();
        }
      };
    });

    const findOneSpy = vi
      .spyOn(userCol, 'findOne')
      .mockImplementation(async (...args: Parameters<typeof userCol.findOne>) => {
        const result = await realFindOne(...args);
        const filterStr = JSON.stringify(args[0] ?? {});
        if (filterStr.includes(doctorUserId) && targetFindCalls < 2) {
          targetFindCalls += 1;
          releaseSecondRead();
          await bothReadPromise;
        }
        return result;
      });

    const collectionSpy = vi
      .spyOn(db, 'collection')
      .mockImplementation((name: string) => {
        if (name === 'user') return userCol as ReturnType<typeof db.collection>;
        return realCollection(name);
      });

    try {
      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ accountStatus: 'suspended', reason: 'Concurrent test 1' }),
        }),
        fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ accountStatus: 'suspended', reason: 'Concurrent test 2' }),
        }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const conflictBody = (await (res1.status === 409 ? res1 : res2).json()) as {
        success: boolean;
        message: string;
      };
      expect(conflictBody.success).toBe(false);
    } finally {
      findOneSpy.mockRestore();
      collectionSpy.mockRestore();
    }

    // Only one audit record was created and user + doctor profile remain consistent
    const afterSuspendAudits = await AccountStatusAudit.find({
      targetUserId: doctorUserId,
    })
      .sort({ createdAt: 1 })
      .lean();
    expect(afterSuspendAudits.length).toBe(initialAuditCount + 1);
    expect(afterSuspendAudits[afterSuspendAudits.length - 1].action).toBe('suspend');

    const storedUser = await db.collection('user').findOne({
      $or: [{ id: doctorUserId }, { _id: new Types.ObjectId(doctorUserId) }],
    });
    expect(storedUser?.accountStatus).toBe('suspended');
    const storedProfile = await DoctorProfile.findById(doctorProfileId).lean();
    expect(storedProfile?.isAccountSuspended).toBe(true);

    // Reactivate doctor back to active for clean state
    const reactivateRes = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(reactivateRes.status).toBe(200);
  });

  it('Handles session deletion failure explicitly without falsely failing suspension and keeps requireAuth blocking access', async () => {
    // Sign in patient to obtain a fresh active session
    const loginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(loginRes.status).toBe(200);
    const activePatientCookie = extractCookieHeader(loginRes);

    const realCollection = db.collection.bind(db);
    const sessionCol = realCollection('session');
    const deleteManySpy = vi
      .spyOn(sessionCol, 'deleteMany')
      .mockRejectedValueOnce(new Error('Simulated session store failure'));
    const collectionSpy = vi
      .spyOn(db, 'collection')
      .mockImplementation((name: string) => {
        if (name === 'session') return sessionCol as ReturnType<typeof db.collection>;
        return realCollection(name);
      });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const suspendRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'Session failure test' }),
      });

      expect(suspendRes.status).toBe(200);
      const suspendJson = (await suspendRes.json()) as {
        success: boolean;
        message: string;
        sessionsRevoked?: boolean;
        warning?: string;
        data: { accountStatus: string };
      };
      expect(suspendJson.success).toBe(true);
      expect(suspendJson.sessionsRevoked).toBe(false);
      expect(suspendJson.warning).toContain('session cleanup failed');
      expect(suspendJson.data.accountStatus).toBe('suspended');
      expect(consoleErrorSpy).toHaveBeenCalled();
    } finally {
      deleteManySpy.mockRestore();
      collectionSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }

    // Even though session deletion failed, requireAuth still blocks access
    const blockedMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: activePatientCookie },
    });
    expect(blockedMe.status).toBe(403);

    // Reactivate patient cleanly
    const reactivateRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(reactivateRes.status).toBe(200);
  });

  it('Blocks reactivation if session cleanup fails, rejects old sessions after reactivation, and allows new login', async () => {
    // 1. Sign in patient to obtain a pre-suspension session
    const preLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(preLoginRes.status).toBe(200);
    const preSuspendCookie = extractCookieHeader(preLoginRes);

    const sessionCol = db.collection('session');
    const preSessionDocs = await sessionCol
      .find({ userId: { $in: [patientId, new Types.ObjectId(patientId)] } })
      .toArray();
    expect(preSessionDocs.length).toBeGreaterThan(0);
    const survivingSessionSnapshot = preSessionDocs[preSessionDocs.length - 1];

    // 2. Suspend patient while session deletion fails
    const realCollection = db.collection.bind(db);
    const deleteManyFailSuspend = vi
      .spyOn(sessionCol, 'deleteMany')
      .mockRejectedValueOnce(new Error('Simulated session store failure on suspend'));
    const colSpy1 = vi.spyOn(db, 'collection').mockImplementation((name: string) => {
      if (name === 'session') return sessionCol as ReturnType<typeof db.collection>;
      return realCollection(name);
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const suspendRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'Stage 20.2 session failure' }),
      });
      expect(suspendRes.status).toBe(200);
      const suspendJson = (await suspendRes.json()) as { sessionsRevoked?: boolean };
      expect(suspendJson.sessionsRevoked).toBe(false);
    } finally {
      deleteManyFailSuspend.mockRestore();
      colSpy1.mockRestore();
    }

    // 3. Attempt reactivation while session cleanup fails -> must NOT reactivate
    const auditCountBeforeFailedReactivate = await AccountStatusAudit.countDocuments({
      targetUserId: patientId,
    });
    const deleteManyFailReactivate = vi
      .spyOn(sessionCol, 'deleteMany')
      .mockRejectedValueOnce(new Error('Simulated session store failure on reactivate'));
    const colSpy2 = vi.spyOn(db, 'collection').mockImplementation((name: string) => {
      if (name === 'session') return sessionCol as ReturnType<typeof db.collection>;
      return realCollection(name);
    });

    try {
      const failedReactivate = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'active', reason: 'Should fail cleanup' }),
      });
      expect(failedReactivate.status).toBe(500);
    } finally {
      deleteManyFailReactivate.mockRestore();
      colSpy2.mockRestore();
      consoleErrorSpy.mockRestore();
    }

    const userStillSuspended = await db.collection('user').findOne({
      $or: [{ id: patientId }, { _id: new Types.ObjectId(patientId) }],
    });
    expect(userStillSuspended?.accountStatus).toBe('suspended');
    expect(
      await AccountStatusAudit.countDocuments({ targetUserId: patientId }),
    ).toBe(auditCountBeforeFailedReactivate);

    // 4. Reactivate cleanly (session cleanup succeeds)
    const cleanReactivate = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active', reason: 'Clean reactivation' }),
    });
    expect(cleanReactivate.status).toBe(200);

    // Even if a pre-suspension session document survived in storage, sessionsInvalidatedAt rejects it
    await sessionCol.insertOne({ ...survivingSessionSnapshot });
    const oldSessionMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: preSuspendCookie },
    });
    expect(oldSessionMe.status).toBe(401);

    const oldGetSession = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: preSuspendCookie },
    });
    expect(await oldGetSession.json()).toBeNull();

    // 5. Newly created session after reactivation works normally
    const newLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(newLoginRes.status).toBe(200);
    const newCookie = extractCookieHeader(newLoginRes);

    const newMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: newCookie },
    });
    expect(newMe.status).toBe(200);

    const newGetSession = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: newCookie },
    });
    const newGetSessionJson = (await newGetSession.json()) as { user?: { id?: string } } | null;
    expect(newGetSessionJson?.user?.id).toBe(patientId);

    // 6. Backward compatibility: user without sessionsInvalidatedAt still authenticates normally
    const neverSuspendedMe = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(neverSuspendedMe.status).toBe(200);
  });

  it('Handles opposite-direction concurrency and blocks stale operations from overwriting newer transitions', async () => {
    const realCollection = db.collection.bind(db);
    const userCol = realCollection('user');
    const realFindOne = userCol.findOne.bind(userCol);
    const realUpdateOne = userCol.updateOne.bind(userCol);

    // 1. Simultaneous suspend + reactivate when doctor is active
    let findCalls = 0;
    let releaseBoth!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      let count = 0;
      releaseBoth = () => {
        count += 1;
        if (count === 2) resolve();
      };
    });

    const findSpy = vi
      .spyOn(userCol, 'findOne')
      .mockImplementation(async (...args: Parameters<typeof userCol.findOne>) => {
        const res = await realFindOne(...args);
        if (JSON.stringify(args[0] ?? {}).includes(doctorUserId) && findCalls < 2) {
          findCalls += 1;
          releaseBoth();
          await bothRead;
        }
        return res;
      });
    const colSpy = vi.spyOn(db, 'collection').mockImplementation((name: string) => {
      if (name === 'user') return userCol as ReturnType<typeof db.collection>;
      return realCollection(name);
    });

    try {
      const [suspendRes, reactivateRes] = await Promise.all([
        fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ accountStatus: 'suspended', reason: 'Opposite concurrent suspend' }),
        }),
        fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ accountStatus: 'active', reason: 'Opposite concurrent reactivate' }),
        }),
      ]);
      expect([suspendRes.status, reactivateRes.status]).toEqual([200, 200]);
    } finally {
      findSpy.mockRestore();
      colSpy.mockRestore();
    }

    const userAfter1 = await db.collection('user').findOne({
      $or: [{ id: doctorUserId }, { _id: new Types.ObjectId(doctorUserId) }],
    });
    const profileAfter1 = await DoctorProfile.findById(doctorProfileId).lean();
    expect(userAfter1?.accountStatus).toBe('suspended');
    expect(profileAfter1?.isAccountSuspended).toBe(true);

    // Reactivate back to active for ABA stale-operation test
    const resetActive = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(resetActive.status).toBe(200);

    // 2. Stale operation (ABA): Request 1 reads active, stalls before updateOne while Request 2 suspends and Request 3 reactivates
    let stalePaused = false;
    let notifyStalePaused!: () => void;
    const stalePausedPromise = new Promise<void>((resolve) => {
      notifyStalePaused = resolve;
    });
    let releaseStale!: () => void;
    const releaseStalePromise = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });

    const updateSpy = vi
      .spyOn(userCol, 'updateOne')
      .mockImplementation(async (...args: Parameters<typeof userCol.updateOne>) => {
        if (!stalePaused && JSON.stringify(args[0] ?? {}).includes(doctorUserId)) {
          stalePaused = true;
          notifyStalePaused();
          await releaseStalePromise;
        }
        return realUpdateOne(...args);
      });
    const colSpyStale = vi.spyOn(db, 'collection').mockImplementation((name: string) => {
      if (name === 'user') return userCol as ReturnType<typeof db.collection>;
      return realCollection(name);
    });

    try {
      const staleSuspendPromise = fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'Stale suspend' }),
      });

      await stalePausedPromise;

      const newerSuspend = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'Newer suspend' }),
      });
      expect(newerSuspend.status).toBe(200);

      const newerReactivate = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'active', reason: 'Newer reactivate' }),
      });
      expect(newerReactivate.status).toBe(200);

      releaseStale();
      const staleRes = await staleSuspendPromise;
      expect(staleRes.status).toBe(409);
    } finally {
      updateSpy.mockRestore();
      colSpyStale.mockRestore();
    }

    const userAfterStale = await db.collection('user').findOne({
      $or: [{ id: doctorUserId }, { _id: new Types.ObjectId(doctorUserId) }],
    });
    const profileAfterStale = await DoctorProfile.findById(doctorProfileId).lean();
    expect(userAfterStale?.accountStatus).toBe('active');
    expect(profileAfterStale?.isAccountSuspended).toBe(false);
  });

  it('Rolls back transaction atomically on DoctorProfile or AccountStatusAudit failure', async () => {
    const initialAudits = await AccountStatusAudit.countDocuments({
      targetUserId: doctorUserId,
    });

    // 1. Failure during DoctorProfile.updateMany
    const doctorSpy = vi
      .spyOn(DoctorProfile, 'updateMany')
      .mockRejectedValueOnce(new Error('Simulated DoctorProfile update failure'));

    try {
      const res = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'DoctorProfile failure test' }),
      });
      expect(res.status).toBe(500);
    } finally {
      doctorSpy.mockRestore();
    }

    let storedUser = await db.collection('user').findOne({
      $or: [{ id: doctorUserId }, { _id: new Types.ObjectId(doctorUserId) }],
    });
    let storedProfile = await DoctorProfile.findById(doctorProfileId).lean();
    expect(storedUser?.accountStatus).toBe('active');
    expect(storedProfile?.isAccountSuspended).toBe(false);
    expect(await AccountStatusAudit.countDocuments({ targetUserId: doctorUserId })).toBe(
      initialAudits,
    );

    // 2. Failure during AccountStatusAudit.create
    const auditSpy = vi
      .spyOn(AccountStatusAudit, 'create')
      .mockRejectedValueOnce(new Error('Simulated Audit create failure'));

    try {
      const res = await fetch(`${baseUrl}/api/users/admin/${doctorUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended', reason: 'Audit failure test' }),
      });
      expect(res.status).toBe(500);
    } finally {
      auditSpy.mockRestore();
    }

    storedUser = await db.collection('user').findOne({
      $or: [{ id: doctorUserId }, { _id: new Types.ObjectId(doctorUserId) }],
    });
    storedProfile = await DoctorProfile.findById(doctorProfileId).lean();
    expect(storedUser?.accountStatus).toBe('active');
    expect(storedProfile?.isAccountSuspended).toBe(false);
    expect(await AccountStatusAudit.countDocuments({ targetUserId: doctorUserId })).toBe(
      initialAudits,
    );
  });

  it('Enforces /api/auth/get-session after-hook for suspended, invalidated, reactivated, and ordinary active sessions', async () => {
    // 1. Ordinary active account (never suspended) retains normal /api/auth/get-session behavior
    const activeGetSession = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(activeGetSession.status).toBe(200);
    const activeGetSessionJson = (await activeGetSession.json()) as {
      session?: { id?: string };
      user?: { email?: string };
    } | null;
    expect(activeGetSessionJson?.user?.email).toBe('patient20_2@medibridge.demo');
    expect(activeGetSessionJson?.session?.id).toBeTruthy();

    // 2. Sign in patient to obtain a pre-suspension session
    const preLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(preLoginRes.status).toBe(200);
    const preSuspendCookie = extractCookieHeader(preLoginRes);

    const sessionCol = db.collection('session');
    const preSessionDocs = await sessionCol
      .find({ userId: { $in: [patientId, new Types.ObjectId(patientId)] } })
      .toArray();
    const survivingSession = preSessionDocs[preSessionDocs.length - 1];

    // Suspend patient with session deletion failing so the session stays in DB
    const realCollection = db.collection.bind(db);
    const deleteManySpy = vi
      .spyOn(sessionCol, 'deleteMany')
      .mockRejectedValueOnce(new Error('Simulated session cleanup failure'));
    const colSpy = vi.spyOn(db, 'collection').mockImplementation((name: string) => {
      if (name === 'session') return sessionCol as ReturnType<typeof db.collection>;
      return realCollection(name);
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const suspendRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ accountStatus: 'suspended' }),
      });
      expect(suspendRes.status).toBe(200);
    } finally {
      deleteManySpy.mockRestore();
      colSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }

    // Suspended account with lingering session receives null from /api/auth/get-session
    const suspendedGetSession = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: preSuspendCookie },
    });
    expect(suspendedGetSession.status).toBe(200);
    expect(await suspendedGetSession.json()).toBeNull();

    // 3. Reactivate patient and re-insert surviving pre-suspension session -> still receives null
    const reactivateRes = await fetch(`${baseUrl}/api/users/admin/${patientId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ accountStatus: 'active' }),
    });
    expect(reactivateRes.status).toBe(200);

    await sessionCol.insertOne({ ...survivingSession });
    const oldSessionAfterReactivate = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: preSuspendCookie },
    });
    expect(oldSessionAfterReactivate.status).toBe(200);
    expect(await oldSessionAfterReactivate.json()).toBeNull();

    // 4. Newly authenticated session after reactivation receives valid session response
    const newLoginRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: patientEmail, password: patientPassword }),
    });
    expect(newLoginRes.status).toBe(200);
    const newCookie = extractCookieHeader(newLoginRes);

    const newGetSession = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: newCookie },
    });
    expect(newGetSession.status).toBe(200);
    const newGetSessionJson = (await newGetSession.json()) as {
      session?: { id?: string };
      user?: { id?: string };
    } | null;
    expect(newGetSessionJson?.user?.id).toBe(patientId);
    expect(newGetSessionJson?.session?.id).toBeTruthy();
  });
});
