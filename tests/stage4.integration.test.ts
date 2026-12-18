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

describe('Stage 4 — Doctor Availability, 30-Min Slots & Concurrent Booking', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operator1Cookie = '';
  let operator2Cookie = '';
  let adminCookie = '';
  let verifiedDoctorId = '';
  let unverifiedDoctorId = '';
  let targetDate = '';
  let firstSlotStart = '';
  let secondSlotStart = '';
  let createdAppointmentId = '';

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
    await DoctorAvailability.deleteMany({});
    await Appointment.deleteMany({});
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
      name: 'Stage4 Admin',
      email: 'admin4@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin4@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient One',
        email: 'p1_s4@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient Two',
        email: 'p2_s4@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S4 Verified',
        email: 'doc1_s4@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator1Cookie = extractCookieHeader(op1);

    const op2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S4 Pending',
        email: 'doc2_s4@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operator2Cookie = extractCookieHeader(op2);

    // Create doctor profiles
    const doc1Res = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        fullName: 'Dr. S4 Verified',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 10,
        registrationNumber: 'BMDC-4001',
        consultationFee: 60,
        location: 'Dhaka',
        clinicName: 'HeartCare Clinic',
        bio: 'Cardiologist available for online and in-person consultations.',
        languages: ['English'],
        consultationType: 'both',
      }),
    });
    verifiedDoctorId = ((await doc1Res.json()) as { data: { _id: string } }).data._id;

    // Admin verifies doctor 1
    await fetch(`${baseUrl}/api/admin/doctors/${verifiedDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });

    const doc2Res = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator2Cookie },
      body: JSON.stringify({
        fullName: 'Dr. S4 Pending',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        qualifications: 'MBBS, FCPS',
        experienceYears: 7,
        registrationNumber: 'BMDC-4002',
        consultationFee: 50,
        location: 'Dhaka',
        clinicName: 'Neuro Clinic',
        bio: 'Neurology specialist awaiting verification.',
        languages: ['English'],
        consultationType: 'online',
      }),
    });
    unverifiedDoctorId = ((await doc2Res.json()) as { data: { _id: string } }).data._id;

    targetDate = getFutureDateStr(3);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Validates availability hours & breaks and enforces operator-only access', async () => {
    const patientAttempt = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ timezone: 'UTC', weeklySchedule: [], unavailableDates: [] }),
    });
    expect(patientAttempt.status).toBe(403);

    // Invalid overlapping breaks / start >= end
    const invalidAvail = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: [
          {
            dayOfWeek: 1,
            isWorking: true,
            startTime: '12:00',
            endTime: '10:00',
            breaks: [],
          },
        ],
        unavailableDates: [],
      }),
    });
    expect(invalidAvail.status).toBe(400);

    // Valid availability for all 7 days (09:00-11:00 with break 10:00-10:30)
    const unavailableFutureDate = getFutureDateStr(5);
    const weeklySchedule = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek,
      isWorking: true,
      startTime: '09:00',
      endTime: '11:00',
      breaks: [{ startTime: '10:00', endTime: '10:30' }],
    }));

    const validAvail = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule,
        unavailableDates: [unavailableFutureDate],
      }),
    });
    expect(validAvail.status).toBe(200);
  });

  it('Generates exact 30-min slots excluding breaks, unavailable dates, past dates, and unverified doctors', async () => {
    // Unverified doctor rejected
    const unverifiedSlots = await fetch(
      `${baseUrl}/api/slots/doctor/${unverifiedDoctorId}?date=${targetDate}`,
    );
    expect(unverifiedSlots.status).toBe(404);

    // Unavailable date returns 0 slots
    const unavailableRes = await fetch(
      `${baseUrl}/api/slots/doctor/${verifiedDoctorId}?date=${getFutureDateStr(5)}`,
    );
    const unavailableJson = (await unavailableRes.json()) as {
      data: { slots: unknown[] };
    };
    expect(unavailableJson.data.slots).toHaveLength(0);

    // Past date returns 0 slots
    const pastRes = await fetch(
      `${baseUrl}/api/slots/doctor/${verifiedDoctorId}?date=2020-01-01`,
    );
    const pastJson = (await pastRes.json()) as { data: { slots: unknown[] } };
    expect(pastJson.data.slots).toHaveLength(0);

    // Valid date returns 3 slots (09:00-09:30, 09:30-10:00, 10:30-11:00), each 30 min
    const slotsRes = await fetch(
      `${baseUrl}/api/slots/doctor/${verifiedDoctorId}?date=${targetDate}`,
    );
    expect(slotsRes.status).toBe(200);
    const slotsJson = (await slotsRes.json()) as {
      data: { slots: Array<{ startTime: string; endTime: string; label: string }> };
    };
    expect(slotsJson.data.slots).toHaveLength(3);
    for (const slot of slotsJson.data.slots) {
      const diff = new Date(slot.endTime).getTime() - new Date(slot.startTime).getTime();
      expect(diff).toBe(30 * 60 * 1000);
    }

    firstSlotStart = slotsJson.data.slots[0].startTime;
    secondSlotStart = slotsJson.data.slots[1].startTime;
  });

  it('Books a slot for a patient and rejects unverified doctor or past slot bookings', async () => {
    // Reject operator trying to book as patient
    const opBook = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        doctorId: verifiedDoctorId,
        slotStart: firstSlotStart,
        consultationType: 'online',
        symptoms: 'Headache and dizziness for two days.',
      }),
    });
    expect(opBook.status).toBe(403);

    // Reject unverified doctor booking
    const unverifiedBook = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        doctorId: unverifiedDoctorId,
        slotStart: firstSlotStart,
        consultationType: 'online',
        symptoms: 'Migraine evaluation request.',
      }),
    });
    expect(unverifiedBook.status).toBe(404);

    // Reject past slot
    const pastBook = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        doctorId: verifiedDoctorId,
        slotStart: '2020-01-01T09:00:00.000Z',
        consultationType: 'online',
        symptoms: 'Past slot test.',
      }),
    });
    expect(pastBook.status).toBe(400);

    // Successful patient booking (including optional contactPhone & medicalHistory)
    const bookRes = await fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        doctorId: verifiedDoctorId,
        slotStart: firstSlotStart,
        consultationType: 'online',
        symptoms: 'Persistent chest tightness during mild exercise.',
        contactPhone: '+8801700000099',
        medicalHistory: 'Mild hypertension',
      }),
    });
    expect(bookRes.status).toBe(201);
    const bookJson = (await bookRes.json()) as {
      data: {
        _id: string;
        status: string;
        paymentStatus: string;
        contactPhone?: string;
        medicalHistory?: string;
      };
    };
    createdAppointmentId = bookJson.data._id;
    expect(bookJson.data.status).toBe('pending');
    expect(bookJson.data.paymentStatus).toBe('pending');
    expect(bookJson.data.contactPhone).toBe('+8801700000099');
    expect(bookJson.data.medicalHistory).toBe('Mild hypertension');

    // Booked slot is excluded from slots and listed in bookedSlots
    const afterSlotsRes = await fetch(
      `${baseUrl}/api/slots/doctor/${verifiedDoctorId}?date=${targetDate}`,
    );
    const afterSlotsJson = (await afterSlotsRes.json()) as {
      data: {
        slots: Array<{ startTime: string }>;
        bookedSlots?: Array<{ startTime: string }>;
      };
    };
    expect(afterSlotsJson.data.slots).toHaveLength(2);
    expect(afterSlotsJson.data.slots.some((s) => s.startTime === firstSlotStart)).toBe(false);
    expect(afterSlotsJson.data.bookedSlots?.some((s) => s.startTime === firstSlotStart)).toBe(
      true,
    );
  });

  it('Prevents double booking under simultaneous booking requests (only one succeeds)', async () => {
    const req1 = fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({
        doctorId: verifiedDoctorId,
        slotStart: secondSlotStart,
        consultationType: 'in-person',
        symptoms: 'Routine blood pressure checkup.',
      }),
    });

    const req2 = fetch(`${baseUrl}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
      body: JSON.stringify({
        doctorId: verifiedDoctorId,
        slotStart: secondSlotStart,
        consultationType: 'online',
        symptoms: 'Follow-up heart palpitation check.',
      }),
    });

    const [res1, res2] = await Promise.all([req1, req2]);
    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([201, 409]);
  });

  it('Enforces patient/operator ownership and valid appointment status transitions', async () => {
    // Patient 2 cannot view or cancel Patient 1's appointment
    const p2View = await fetch(`${baseUrl}/api/appointments/${createdAppointmentId}`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(p2View.status).toBe(403);

    const p2Cancel = await fetch(`${baseUrl}/api/appointments/${createdAppointmentId}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient2Cookie },
    });
    expect(p2Cancel.status).toBe(403);

    // Operator 2 cannot view or update Operator 1's appointment
    const op2View = await fetch(`${baseUrl}/api/appointments/${createdAppointmentId}`, {
      headers: { Cookie: operator2Cookie },
    });
    expect(op2View.status).toBe(403);

    const op2Status = await fetch(`${baseUrl}/api/appointments/${createdAppointmentId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: operator2Cookie },
      body: JSON.stringify({ status: 'confirmed' }),
    });
    expect(op2Status.status).toBe(403);

    // Invalid transition: pending -> completed is disallowed
    const invalidTransition = await fetch(
      `${baseUrl}/api/appointments/${createdAppointmentId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
        body: JSON.stringify({ status: 'completed' }),
      },
    );
    expect(invalidTransition.status).toBe(400);

    // Valid transition: pending -> confirmed -> completed
    const confirmRes = await fetch(
      `${baseUrl}/api/appointments/${createdAppointmentId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
        body: JSON.stringify({ status: 'confirmed' }),
      },
    );
    expect(confirmRes.status).toBe(200);

    const completeRes = await fetch(
      `${baseUrl}/api/appointments/${createdAppointmentId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
        body: JSON.stringify({ status: 'completed' }),
      },
    );
    expect(completeRes.status).toBe(200);
  });

  it('Persists, edits, validates, and protects active appointments on availability updates', async () => {
    // 1. Persisted schedule is returned on GET /api/availability/me
    const getRes = await fetch(`${baseUrl}/api/availability/me`, {
      headers: { Cookie: operator1Cookie },
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      data: { timezone: string; weeklySchedule: Array<{ dayOfWeek: number; breaks: unknown[] }> };
    };
    expect(getJson.data.timezone).toBe('UTC');
    expect(getJson.data.weeklySchedule).toHaveLength(7);

    // 2. Rejects break outside working hours (400)
    const outsideBreakRes = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: [
          {
            dayOfWeek: 1,
            isWorking: true,
            startTime: '09:00',
            endTime: '12:00',
            breaks: [{ startTime: '13:00', endTime: '14:00' }],
          },
        ],
        unavailableDates: [],
      }),
    });
    expect(outsideBreakRes.status).toBe(400);

    // 3. Rejects overlapping breaks (400)
    const overlapBreakRes = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: [
          {
            dayOfWeek: 1,
            isWorking: true,
            startTime: '09:00',
            endTime: '17:00',
            breaks: [
              { startTime: '12:00', endTime: '13:00' },
              { startTime: '12:30', endTime: '13:30' },
            ],
          },
        ],
        unavailableDates: [],
      }),
    });
    expect(overlapBreakRes.status).toBe(400);

    // 4. Rejects < 30 min window and invalid timezone (400)
    const shortRes = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'Invalid/Timezone',
        weeklySchedule: [
          { dayOfWeek: 1, isWorking: true, startTime: '09:00', endTime: '09:15', breaks: [] },
        ],
        unavailableDates: [],
      }),
    });
    expect(shortRes.status).toBe(400);

    // 5. Conflict protection: secondSlotStart is still pending on targetDate -> marking targetDate unavailable returns 409
    const conflictRes = await fetch(`${baseUrl}/api/availability/me`, {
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
        unavailableDates: [targetDate],
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 6. Non-conflicting edit (removing break, extending endTime to 12:00) succeeds and persists
    const editedSchedule = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek,
      isWorking: true,
      startTime: '09:00',
      endTime: '12:00',
      breaks: [],
    }));
    const editRes = await fetch(`${baseUrl}/api/availability/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: editedSchedule,
        unavailableDates: [],
      }),
    });
    expect(editRes.status).toBe(200);

    const afterEditGet = await fetch(`${baseUrl}/api/availability/me`, {
      headers: { Cookie: operator1Cookie },
    });
    const afterEditJson = (await afterEditGet.json()) as {
      data: { weeklySchedule: Array<{ endTime: string; breaks: unknown[] }> };
    };
    expect(afterEditJson.data.weeklySchedule[0].endTime).toBe('12:00');
    expect(afterEditJson.data.weeklySchedule[0].breaks).toEqual([]);
  });

  it('Supports arbitrary doctor-controlled working/off day combinations across all 7 days', async () => {
    // Clear any active pending appointment from earlier tests so all 7 days can be freely toggled
    const queueRes = await fetch(`${baseUrl}/api/appointments/operator/queue`, {
      headers: { Cookie: operator1Cookie },
    });
    const queueJson = (await queueRes.json()) as {
      data: Array<{ _id: string; status: string }>;
    };
    for (const appt of queueJson.data ?? []) {
      if (appt.status === 'pending') {
        await fetch(`${baseUrl}/api/appointments/${appt._id}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
          body: JSON.stringify({ status: 'rejected' }),
        });
      }
    }

    // Helper: pick future dates for each dayOfWeek (0=Sun..6=Sat) at least 10 days out
    const dateForDow = new Map<number, string>();
    for (let offset = 10; offset <= 20 && dateForDow.size < 7; offset += 1) {
      const dateStr = getFutureDateStr(offset);
      const dow = new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
      if (!dateForDow.has(dow)) {
        dateForDow.set(dow, dateStr);
      }
    }

    const saveWorkingDays = async (workingDays: Set<number>) => {
      const weeklySchedule = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        dayOfWeek,
        isWorking: workingDays.has(dayOfWeek),
        startTime: '10:00',
        endTime: '12:00',
        breaks: [],
      }));
      const res = await fetch(`${baseUrl}/api/availability/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: operator1Cookie },
        body: JSON.stringify({ timezone: 'Asia/Dhaka', weeklySchedule, unavailableDates: [] }),
      });
      expect(res.status).toBe(200);

      // Verify persistence via GET /api/availability/me
      const getRes = await fetch(`${baseUrl}/api/availability/me`, {
        headers: { Cookie: operator1Cookie },
      });
      const getJson = (await getRes.json()) as {
        data: { weeklySchedule: Array<{ dayOfWeek: number; isWorking: boolean }> };
      };
      for (const d of getJson.data.weeklySchedule) {
        expect(d.isWorking).toBe(workingDays.has(d.dayOfWeek));
      }

      // Verify patient slots match every day's working/off flag
      for (const [dow, dateStr] of dateForDow.entries()) {
        const slotsRes = await fetch(
          `${baseUrl}/api/slots/doctor/${verifiedDoctorId}?date=${dateStr}`,
        );
        expect(slotsRes.status).toBe(200);
        const slotsJson = (await slotsRes.json()) as {
          data: { slots: unknown[]; availabilityConfigured: boolean };
        };
        expect(slotsJson.data.availabilityConfigured).toBe(true);
        expect(slotsJson.data.slots).toHaveLength(workingDays.has(dow) ? 4 : 0);
      }
    };

    // 1. Sunday–Thursday working, Friday/Saturday off
    await saveWorkingDays(new Set([0, 1, 2, 3, 4]));
    // 2. Saturday–Wednesday working, Thursday/Friday off
    await saveWorkingDays(new Set([6, 0, 1, 2, 3]));
    // 3. All 7 days working
    await saveWorkingDays(new Set([0, 1, 2, 3, 4, 5, 6]));
    // 4. Saturday & Sunday off (Monday–Friday working)
    await saveWorkingDays(new Set([1, 2, 3, 4, 5]));
    // 5. Change existing working day (Monday=1) into an off day
    await saveWorkingDays(new Set([2, 3, 4, 5]));
    // 6. Change existing off day (Saturday=6) into a working day
    await saveWorkingDays(new Set([2, 3, 4, 5, 6]));
  });
});
