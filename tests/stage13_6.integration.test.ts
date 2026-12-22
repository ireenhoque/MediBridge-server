import 'dotenv/config';
import type { Server } from 'node:http';
import type { IndexDescription } from 'mongodb';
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

interface PaginationMetadata {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

interface ListResponse<T> {
  success: boolean;
  data: T[];
  pagination: PaginationMetadata;
}

function hasIndex(indexes: IndexDescription[], expectedKey: Record<string, number>): boolean {
  return indexes.some((index) => {
    const keyEntries = Object.entries(index.key);
    const expectedEntries = Object.entries(expectedKey);
    return (
      keyEntries.length === expectedEntries.length &&
      expectedEntries.every(([field, direction]) => index.key[field] === direction)
    );
  });
}

describe('Stage 13.6 — Admin Management & Scalability', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let adminCookie = '';
  let patientCookie = '';
  let operatorCookie = '';
  let patientUserId = '';
  let patientEmail = '';
  let operatorUserId = '';

  let doctorProfiles: Array<{ _id: Types.ObjectId; userId: string; fullName: string }> = [];
  let appointments: Array<{ _id: Types.ObjectId; slotStart: Date }> = [];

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

    await Department.syncIndexes();
    await DoctorProfile.syncIndexes();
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
      name: 'Stage136 Admin',
      email: 'admin136@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin136@medibridge.demo', password: 'AdminPassword1' }),
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = extractCookieHeader(adminLogin);

    const register = async (
      name: string,
      email: string,
      role: 'patient' | 'operator',
    ) => {
      const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          email,
          password: 'MemberPassword1',
          role,
        }),
      });
      expect(res.status).toBe(200);
      const cookie = extractCookieHeader(res);
      const me = await fetch(`${baseUrl}/api/users/me`, { headers: { Cookie: cookie } });
      const json = (await me.json()) as { data: { id: string; email: string } };
      return { cookie, userId: json.data.id, email: json.data.email };
    };

    const patient = await register(
      'Stage136 Patient',
      'patient136@medibridge.demo',
      'patient',
    );
    patientCookie = patient.cookie;
    patientUserId = patient.userId;
    patientEmail = patient.email;

    const operator = await register('Dr. Ayesha Rahman', 'operator136@medibridge.demo', 'operator');
    operatorCookie = operator.cookie;
    operatorUserId = operator.userId;

    const departmentNames = [
      ['Cardiology', 'cardiology', true],
      ['Neurology', 'neurology', true],
      ['Dermatology', 'dermatology', false],
      ...Array.from({ length: 9 }, (_, i) => {
        const index = String(i + 1).padStart(2, '0');
        return [`Specialty ${index}`, `specialty-${index}`, i % 2 === 0];
      }),
    ] as Array<[string, string, boolean]>;

    await Department.create(
      departmentNames.map(([name, slug, isActive]) => ({
        name,
        slug,
        description: `${name} department for Stage 13.6 integration tests.`,
        iconName: 'stethoscope',
        commonConditions: [],
        isActive,
      })),
    );

    const doctorFixtures = [
      {
        fullName: 'Dr. Ayesha Rahman',
        userId: operatorUserId,
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'both',
        verificationStatus: 'verified',
        isActive: true,
      },
      {
        fullName: 'Dr. Karim Hossain',
        userId: 'stage136-doctor-user-02',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'online',
        verificationStatus: 'pending',
        isActive: true,
      },
      {
        fullName: 'Dr. Nusrat Jahan',
        userId: 'stage136-doctor-user-03',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        consultationType: 'in-person',
        verificationStatus: 'rejected',
        isActive: false,
      },
      {
        fullName: 'Dr. Bulk Doctor 01',
        userId: 'stage136-doctor-user-04',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'both',
        verificationStatus: 'verified',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 02',
        userId: 'stage136-doctor-user-05',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'online',
        verificationStatus: 'pending',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 03',
        userId: 'stage136-doctor-user-06',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        consultationType: 'in-person',
        verificationStatus: 'verified',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 04',
        userId: 'stage136-doctor-user-07',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        consultationType: 'both',
        verificationStatus: 'pending',
        isActive: false,
      },
      {
        fullName: 'Dr. Bulk Doctor 05',
        userId: 'stage136-doctor-user-08',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'in-person',
        verificationStatus: 'rejected',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 06',
        userId: 'stage136-doctor-user-09',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        consultationType: 'online',
        verificationStatus: 'verified',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 07',
        userId: 'stage136-doctor-user-10',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'both',
        verificationStatus: 'verified',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 08',
        userId: 'stage136-doctor-user-11',
        departmentSlug: 'neurology',
        specialty: 'Neurology',
        consultationType: 'both',
        verificationStatus: 'pending',
        isActive: true,
      },
      {
        fullName: 'Dr. Bulk Doctor 09',
        userId: 'stage136-doctor-user-12',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        consultationType: 'online',
        verificationStatus: 'rejected',
        isActive: false,
      },
    ] as const;

    const createdDoctors = await DoctorProfile.create(
      doctorFixtures.map((fixture, index) => ({
        ...fixture,
        registrationNumber: `BMDC-136${index + 1}`,
        qualifications: 'MBBS, FCPS',
        experienceYears: 8,
        consultationFee: 1000 + index * 100,
        location: 'Dhaka',
        clinicName: 'MediBridge Test Clinic',
        bio: 'Specialist profile used for Stage 13.6 admin list tests.',
        languages: ['English'],
        createdAt: new Date(Date.UTC(2026, 0, index + 1)),
      })),
    );
    doctorProfiles = createdDoctors.map((d) => ({
      _id: d._id as Types.ObjectId,
      userId: d.userId,
      fullName: d.fullName,
    }));

    const statusPairs: Array<[string, string]> = [
      ['pending', 'pending'],
      ['confirmed', 'paid'],
      ['completed', 'paid'],
      ['cancelled', 'failed'],
      ['rejected', 'failed'],
      ['pending', 'pending'],
      ['confirmed', 'paid'],
      ['completed', 'refunded'],
      ['cancelled', 'pending'],
      ['rejected', 'failed'],
      ['confirmed', 'paid'],
      ['completed', 'paid'],
    ];

    const createdAppointments = await Appointment.create(
      statusPairs.map(([status, paymentStatus], index) => {
        const day = index + 1;
        const isEven = day % 2 === 0;
        const doctor = doctorProfiles[index < 6 ? 0 : 1];
        const slotStart = new Date(Date.UTC(2026, 10, day, 10, 0, 0));
        return {
          patientId: isEven ? patientUserId : 'patient-beta-id',
          patientName: isEven ? 'Stage136 Patient' : 'Beta Patient',
          patientEmail: isEven ? patientEmail : 'beta136@medibridge.demo',
          doctorId: doctor._id,
          doctorUserId: doctor.userId,
          doctorName: doctor.fullName,
          departmentSlug: 'cardiology',
          slotStart,
          slotEnd: new Date(slotStart.getTime() + 30 * 60 * 1000),
          consultationType: 'online',
          consultationFee: 1200,
          symptoms: 'Routine follow-up consultation.',
          status,
          paymentStatus,
          createdAt: new Date(Date.UTC(2026, 9, day, 9, 0, 0)),
        };
      }),
    );
    appointments = createdAppointments.map((a) => ({
      _id: a._id as Types.ObjectId,
      slotStart: a.slotStart,
    }));

    const bulkUsers = Array.from({ length: 11 }, (_, i) => {
      const index = i + 1;
      const role = index % 5 === 0 ? 'operator' : 'patient';
      const createdAt = new Date(Date.UTC(2026, 1, index, 8, 0, 0));
      return {
        id: `bulk-user-${index}`,
        name: `Bulk User ${String(index).padStart(2, '0')}`,
        email: `bulk.user${index}@medibridge.demo`,
        role,
        emailVerified: index % 2 === 0,
        verificationStatus: role === 'operator' ? 'pending' : 'none',
        createdAt,
        updatedAt: createdAt,
      };
    });
    await db.collection('user').insertMany(bulkUsers);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Restricts all four administrative list endpoints to admin users', async () => {
    const endpoints = [
      '/api/admin/doctors',
      '/api/admin/departments',
      '/api/admin/appointments',
      '/api/users/admin/list',
    ];

    for (const endpoint of endpoints) {
      expect((await fetch(`${baseUrl}${endpoint}`)).status).toBe(401);
      expect(
        (await fetch(`${baseUrl}${endpoint}`, { headers: { Cookie: patientCookie } })).status,
      ).toBe(403);
      expect(
        (await fetch(`${baseUrl}${endpoint}`, { headers: { Cookie: operatorCookie } })).status,
      ).toBe(403);
      expect(
        (await fetch(`${baseUrl}${endpoint}`, { headers: { Cookie: adminCookie } })).status,
      ).toBe(200);
    }
  });

  it('Paginates doctors with defaults, custom pages, maximum limit, and boundaries', async () => {
    const defaultRes = await fetch(`${baseUrl}/api/admin/doctors`, {
      headers: { Cookie: adminCookie },
    });
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as ListResponse<{
      _id: string;
      fullName: string;
      registrationNumber: string;
      verificationStatus: string;
    }>;
    expect(defaultJson.success).toBe(true);
    expect(defaultJson.data).toHaveLength(10);
    expect(defaultJson.data[0]).toHaveProperty('_id');
    expect(defaultJson.data[0]).toHaveProperty('fullName');
    expect(defaultJson.data[0]).toHaveProperty('registrationNumber');
    expect(defaultJson.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 12,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });

    const secondPageRes = await fetch(`${baseUrl}/api/admin/doctors?page=2`, {
      headers: { Cookie: adminCookie },
    });
    const secondPageJson = (await secondPageRes.json()) as ListResponse<unknown>;
    expect(secondPageJson.data).toHaveLength(2);
    expect(secondPageJson.pagination).toEqual({
      page: 2,
      limit: 10,
      total: 12,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
    });

    const customRes = await fetch(`${baseUrl}/api/admin/doctors?page=2&limit=5`, {
      headers: { Cookie: adminCookie },
    });
    const customJson = (await customRes.json()) as ListResponse<unknown>;
    expect(customJson.data).toHaveLength(5);
    expect(customJson.pagination).toEqual({
      page: 2,
      limit: 5,
      total: 12,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
    });

    const lastPageRes = await fetch(`${baseUrl}/api/admin/doctors?page=3&limit=5`, {
      headers: { Cookie: adminCookie },
    });
    const lastPageJson = (await lastPageRes.json()) as ListResponse<unknown>;
    expect(lastPageJson.data).toHaveLength(2);
    expect(lastPageJson.pagination.hasNextPage).toBe(false);
    expect(lastPageJson.pagination.hasPreviousPage).toBe(true);

    const beyondRes = await fetch(`${baseUrl}/api/admin/doctors?page=9&limit=5`, {
      headers: { Cookie: adminCookie },
    });
    const beyondJson = (await beyondRes.json()) as ListResponse<unknown>;
    expect(beyondJson.data).toEqual([]);
    expect(beyondJson.pagination.total).toBe(12);
    expect(beyondJson.pagination.hasNextPage).toBe(false);
    expect(beyondJson.pagination.hasPreviousPage).toBe(true);

    const maxLimitRes = await fetch(`${baseUrl}/api/admin/doctors?limit=50`, {
      headers: { Cookie: adminCookie },
    });
    expect(maxLimitRes.status).toBe(200);
    const maxLimitJson = (await maxLimitRes.json()) as ListResponse<unknown>;
    expect(maxLimitJson.data).toHaveLength(12);
    expect(maxLimitJson.pagination).toEqual({
      page: 1,
      limit: 50,
      total: 12,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
    });
  });

  it('Searches and filters doctors, including combined filters and escaped regex input', async () => {
    const searchRes = await fetch(`${baseUrl}/api/admin/doctors?search=ayesha`, {
      headers: { Cookie: adminCookie },
    });
    const searchJson = (await searchRes.json()) as ListResponse<{ fullName: string }>;
    expect(searchJson.data.map((d) => d.fullName)).toEqual(['Dr. Ayesha Rahman']);
    expect(searchJson.pagination.total).toBe(1);

    const verificationRes = await fetch(
      `${baseUrl}/api/admin/doctors?verificationStatus=pending`,
      { headers: { Cookie: adminCookie } },
    );
    const verificationJson = (await verificationRes.json()) as ListResponse<unknown>;
    expect(verificationJson.pagination.total).toBe(4);

    const specialtyRes = await fetch(`${baseUrl}/api/admin/doctors?specialty=Cardio`, {
      headers: { Cookie: adminCookie },
    });
    const specialtyJson = (await specialtyRes.json()) as ListResponse<unknown>;
    expect(specialtyJson.pagination.total).toBe(7);

    const departmentRes = await fetch(`${baseUrl}/api/admin/doctors?department=neurology`, {
      headers: { Cookie: adminCookie },
    });
    const departmentJson = (await departmentRes.json()) as ListResponse<unknown>;
    expect(departmentJson.pagination.total).toBe(5);

    const combinedRes = await fetch(
      `${baseUrl}/api/admin/doctors?verificationStatus=verified&consultationType=both&department=cardiology`,
      { headers: { Cookie: adminCookie } },
    );
    const combinedJson = (await combinedRes.json()) as ListResponse<unknown>;
    expect(combinedJson.pagination.total).toBe(3);

    const inactiveRes = await fetch(`${baseUrl}/api/admin/doctors?isActive=false`, {
      headers: { Cookie: adminCookie },
    });
    const inactiveJson = (await inactiveRes.json()) as ListResponse<unknown>;
    expect(inactiveJson.pagination.total).toBe(3);

    const regexRes = await fetch(`${baseUrl}/api/admin/doctors?search=.*`, {
      headers: { Cookie: adminCookie },
    });
    const regexJson = (await regexRes.json()) as ListResponse<unknown>;
    expect(regexJson.data).toEqual([]);
    expect(regexJson.pagination.total).toBe(0);
  });

  it('Paginates and filters departments by search and active status', async () => {
    const defaultRes = await fetch(`${baseUrl}/api/admin/departments`, {
      headers: { Cookie: adminCookie },
    });
    const defaultJson = (await defaultRes.json()) as ListResponse<{
      name: string;
      isActive: boolean;
    }>;
    expect(defaultJson.data).toHaveLength(10);
    expect(defaultJson.data[0]).toMatchObject({ name: 'Cardiology', isActive: true });
    expect(defaultJson.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 12,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });

    const page2Res = await fetch(`${baseUrl}/api/admin/departments?page=2&limit=10`, {
      headers: { Cookie: adminCookie },
    });
    const page2Json = (await page2Res.json()) as ListResponse<unknown>;
    expect(page2Json.data).toHaveLength(2);

    const customRes = await fetch(`${baseUrl}/api/admin/departments?page=2&limit=5`, {
      headers: { Cookie: adminCookie },
    });
    const customJson = (await customRes.json()) as ListResponse<unknown>;
    expect(customJson.data).toHaveLength(5);
    expect(customJson.pagination.totalPages).toBe(3);

    const searchRes = await fetch(`${baseUrl}/api/admin/departments?search=cardio`, {
      headers: { Cookie: adminCookie },
    });
    const searchJson = (await searchRes.json()) as ListResponse<{ name: string }>;
    expect(searchJson.data.map((d) => d.name)).toEqual(['Cardiology']);
    expect(searchJson.pagination.total).toBe(1);

    const activeRes = await fetch(`${baseUrl}/api/admin/departments?isActive=true`, {
      headers: { Cookie: adminCookie },
    });
    const activeJson = (await activeRes.json()) as ListResponse<unknown>;
    // Active: Cardiology, Neurology, plus Specialty 01, 03, 05, 07, 09.
    expect(activeJson.pagination.total).toBe(7);

    const combinedRes = await fetch(
      `${baseUrl}/api/admin/departments?search=Specialty&isActive=false&limit=20`,
      { headers: { Cookie: adminCookie } },
    );
    const combinedJson = (await combinedRes.json()) as ListResponse<unknown>;
    // Inactive specialties: 02, 04, 06, 08.
    expect(combinedJson.pagination.total).toBe(4);
    expect(combinedJson.data).toHaveLength(4);

    const regexRes = await fetch(`${baseUrl}/api/admin/departments?search=.*`, {
      headers: { Cookie: adminCookie },
    });
    const regexJson = (await regexRes.json()) as ListResponse<unknown>;
    expect(regexJson.data).toEqual([]);
    expect(regexJson.pagination.total).toBe(0);
  });

  it('Paginates and filters appointments by patient, doctor, statuses, date range, and sort', async () => {
    const defaultRes = await fetch(`${baseUrl}/api/admin/appointments`, {
      headers: { Cookie: adminCookie },
    });
    const defaultJson = (await defaultRes.json()) as ListResponse<{
      _id: string;
      patientName: string;
      doctorName: string;
      status: string;
      paymentStatus: string;
    }>;
    expect(defaultJson.data).toHaveLength(10);
    expect(defaultJson.data[0]).toHaveProperty('_id');
    expect(defaultJson.data[0]).toHaveProperty('patientName');
    expect(defaultJson.data[0]).toHaveProperty('doctorName');
    expect(defaultJson.data[0]).toHaveProperty('status');
    expect(defaultJson.data[0]).toHaveProperty('paymentStatus');
    expect(defaultJson.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 12,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });

    const page2Res = await fetch(`${baseUrl}/api/admin/appointments?page=2&limit=10`, {
      headers: { Cookie: adminCookie },
    });
    const page2Json = (await page2Res.json()) as ListResponse<unknown>;
    expect(page2Json.data).toHaveLength(2);

    const statusRes = await fetch(`${baseUrl}/api/admin/appointments?status=confirmed`, {
      headers: { Cookie: adminCookie },
    });
    const statusJson = (await statusRes.json()) as ListResponse<{ status: string }>;
    expect(statusJson.pagination.total).toBe(3);
    expect(statusJson.data.every((a) => a.status === 'confirmed')).toBe(true);

    const paidRes = await fetch(`${baseUrl}/api/admin/appointments?paymentStatus=paid`, {
      headers: { Cookie: adminCookie },
    });
    const paidJson = (await paidRes.json()) as ListResponse<unknown>;
    expect(paidJson.pagination.total).toBe(5);

    const combinedRes = await fetch(
      `${baseUrl}/api/admin/appointments?status=confirmed&paymentStatus=paid`,
      { headers: { Cookie: adminCookie } },
    );
    const combinedJson = (await combinedRes.json()) as ListResponse<unknown>;
    expect(combinedJson.pagination.total).toBe(3);

    const dateRangeRes = await fetch(
      `${baseUrl}/api/admin/appointments?from=2026-11-05&to=2026-11-08`,
      { headers: { Cookie: adminCookie } },
    );
    const dateRangeJson = (await dateRangeRes.json()) as ListResponse<{
      slotStart: string;
    }>;
    expect(dateRangeJson.data).toHaveLength(4);
    expect(dateRangeJson.pagination.total).toBe(4);
    expect(
      dateRangeJson.data.every((a) => {
        const date = a.slotStart.slice(0, 10);
        return date >= '2026-11-05' && date <= '2026-11-08';
      }),
    ).toBe(true);

    const combinedDateRes = await fetch(
      `${baseUrl}/api/admin/appointments?status=completed&from=2026-11-05&to=2026-11-08`,
      { headers: { Cookie: adminCookie } },
    );
    const combinedDateJson = (await combinedDateRes.json()) as ListResponse<unknown>;
    expect(combinedDateJson.pagination.total).toBe(1);

    const patientRes = await fetch(`${baseUrl}/api/admin/appointments?patient=Beta`, {
      headers: { Cookie: adminCookie },
    });
    const patientJson = (await patientRes.json()) as ListResponse<{ patientName: string }>;
    expect(patientJson.pagination.total).toBe(6);
    expect(patientJson.data.every((a) => a.patientName === 'Beta Patient')).toBe(true);

    const patientIdRes = await fetch(
      `${baseUrl}/api/admin/appointments?patient=${encodeURIComponent(patientUserId)}`,
      { headers: { Cookie: adminCookie } },
    );
    const patientIdJson = (await patientIdRes.json()) as ListResponse<unknown>;
    expect(patientIdJson.pagination.total).toBe(6);

    const patientEmailRes = await fetch(
      `${baseUrl}/api/admin/appointments?patient=${encodeURIComponent('beta136@medibridge.demo')}`,
      { headers: { Cookie: adminCookie } },
    );
    const patientEmailJson = (await patientEmailRes.json()) as ListResponse<unknown>;
    expect(patientEmailJson.pagination.total).toBe(6);

    const doctorNameRes = await fetch(
      `${baseUrl}/api/admin/appointments?doctor=${encodeURIComponent('Ayesha')}`,
      { headers: { Cookie: adminCookie } },
    );
    const doctorNameJson = (await doctorNameRes.json()) as ListResponse<{ doctorName: string }>;
    expect(doctorNameJson.pagination.total).toBe(6);
    expect(doctorNameJson.data.every((a) => a.doctorName === 'Dr. Ayesha Rahman')).toBe(true);

    const doctorIdRes = await fetch(
      `${baseUrl}/api/admin/appointments?doctor=${doctorProfiles[1]._id.toString()}`,
      { headers: { Cookie: adminCookie } },
    );
    const doctorIdJson = (await doctorIdRes.json()) as ListResponse<unknown>;
    expect(doctorIdJson.pagination.total).toBe(6);

    const doctorUserIdRes = await fetch(
      `${baseUrl}/api/admin/appointments?doctor=stage136-doctor-user-02`,
      { headers: { Cookie: adminCookie } },
    );
    const doctorUserIdJson = (await doctorUserIdRes.json()) as ListResponse<unknown>;
    expect(doctorUserIdJson.pagination.total).toBe(6);

    const sortedAscRes = await fetch(
      `${baseUrl}/api/admin/appointments?sortBy=slotStart&sortOrder=asc&limit=3`,
      { headers: { Cookie: adminCookie } },
    );
    const sortedAscJson = (await sortedAscRes.json()) as ListResponse<{ slotStart: string }>;
    expect(sortedAscJson.data.map((a) => a.slotStart.slice(0, 10))).toEqual([
      '2026-11-01',
      '2026-11-02',
      '2026-11-03',
    ]);

    const sortedDescRes = await fetch(
      `${baseUrl}/api/admin/appointments?sortBy=slotStart&sortOrder=desc&limit=3`,
      { headers: { Cookie: adminCookie } },
    );
    const sortedDescJson = (await sortedDescRes.json()) as ListResponse<{ slotStart: string }>;
    expect(sortedDescJson.data.map((a) => a.slotStart.slice(0, 10))).toEqual([
      '2026-11-12',
      '2026-11-11',
      '2026-11-10',
    ]);

    const regexRes = await fetch(`${baseUrl}/api/admin/appointments?patient=.*`, {
      headers: { Cookie: adminCookie },
    });
    const regexJson = (await regexRes.json()) as ListResponse<unknown>;
    expect(regexJson.data).toEqual([]);
    expect(regexJson.pagination.total).toBe(0);
  });

  it('Paginates and filters users safely by search, role, and account status', async () => {
    const defaultRes = await fetch(`${baseUrl}/api/users/admin/list`, {
      headers: { Cookie: adminCookie },
    });
    const defaultJson = (await defaultRes.json()) as ListResponse<{
      id: string;
      name: string;
      email: string;
      role: string;
      verificationStatus: string;
      emailVerified: boolean;
      createdAt: string | null;
      password?: string;
    }>;
    expect(defaultJson.data).toHaveLength(10);
    expect(defaultJson.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 14,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });
    expect(Object.keys(defaultJson.data[0]).sort()).toEqual(
      [
        'accountStatus',
        'createdAt',
        'email',
        'emailVerified',
        'id',
        'name',
        'role',
        'verificationStatus',
      ].sort(),
    );
    expect(defaultJson.data[0].password).toBeUndefined();

    const page2Res = await fetch(`${baseUrl}/api/users/admin/list?page=2&limit=10`, {
      headers: { Cookie: adminCookie },
    });
    const page2Json = (await page2Res.json()) as ListResponse<unknown>;
    expect(page2Json.data).toHaveLength(4);
    expect(page2Json.pagination).toEqual({
      page: 2,
      limit: 10,
      total: 14,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
    });

    const customRes = await fetch(`${baseUrl}/api/users/admin/list?page=3&limit=5`, {
      headers: { Cookie: adminCookie },
    });
    const customJson = (await customRes.json()) as ListResponse<unknown>;
    expect(customJson.data).toHaveLength(4);
    expect(customJson.pagination.totalPages).toBe(3);

    const nameSearchRes = await fetch(`${baseUrl}/api/users/admin/list?search=Bulk%20User`, {
      headers: { Cookie: adminCookie },
    });
    const nameSearchJson = (await nameSearchRes.json()) as ListResponse<{ name: string }>;
    expect(nameSearchJson.pagination.total).toBe(11);
    expect(nameSearchJson.data).toHaveLength(10);

    const emailSearchRes = await fetch(
      `${baseUrl}/api/users/admin/list?search=bulk.user5@medibridge.demo`,
      { headers: { Cookie: adminCookie } },
    );
    const emailSearchJson = (await emailSearchRes.json()) as ListResponse<{ email: string }>;
    expect(emailSearchJson.data.map((u) => u.email)).toEqual(['bulk.user5@medibridge.demo']);

    const patientRoleRes = await fetch(`${baseUrl}/api/users/admin/list?role=patient`, {
      headers: { Cookie: adminCookie },
    });
    const patientRoleJson = (await patientRoleRes.json()) as ListResponse<{ role: string }>;
    // Registered patient plus 9 bulk patients.
    expect(patientRoleJson.pagination.total).toBe(10);
    expect(patientRoleJson.data.every((u) => u.role === 'patient')).toBe(true);

    const operatorRoleRes = await fetch(`${baseUrl}/api/users/admin/list?role=operator`, {
      headers: { Cookie: adminCookie },
    });
    const operatorRoleJson = (await operatorRoleRes.json()) as ListResponse<{ role: string }>;
    expect(operatorRoleJson.pagination.total).toBe(3);

    const adminRoleRes = await fetch(`${baseUrl}/api/users/admin/list?role=admin`, {
      headers: { Cookie: adminCookie },
    });
    const adminRoleJson = (await adminRoleRes.json()) as ListResponse<{ role: string }>;
    expect(adminRoleJson.pagination.total).toBe(1);

    const combinedRes = await fetch(
      `${baseUrl}/api/users/admin/list?search=Bulk%20User&role=patient&emailVerified=true`,
      { headers: { Cookie: adminCookie } },
    );
    const combinedJson = (await combinedRes.json()) as ListResponse<{
      role: string;
      emailVerified: boolean;
    }>;
    expect(combinedJson.pagination.total).toBe(4);
    expect(
      combinedJson.data.every((u) => u.role === 'patient' && u.emailVerified === true),
    ).toBe(true);

    const verificationRes = await fetch(
      `${baseUrl}/api/users/admin/list?verificationStatus=none&limit=50`,
      { headers: { Cookie: adminCookie } },
    );
    const verificationJson = (await verificationRes.json()) as ListResponse<{
      verificationStatus: string;
    }>;
    // Admin, registered patient, and 9 bulk patients.
    expect(verificationJson.pagination.total).toBe(11);
    expect(verificationJson.data).toHaveLength(11);
    expect(verificationJson.data.every((u) => u.verificationStatus === 'none')).toBe(true);

    const regexRes = await fetch(`${baseUrl}/api/users/admin/list?search=.*`, {
      headers: { Cookie: adminCookie },
    });
    const regexJson = (await regexRes.json()) as ListResponse<unknown>;
    expect(regexJson.data).toEqual([]);
    expect(regexJson.pagination.total).toBe(0);
  });

  it('Rejects invalid pagination, filter, sort, and date query parameters', async () => {
    const adminGet = (path: string) =>
      fetch(`${baseUrl}${path}`, { headers: { Cookie: adminCookie } });

    const doctorInvalid = [
      '/api/admin/doctors?page=0',
      '/api/admin/doctors?page=-1',
      '/api/admin/doctors?page=abc',
      '/api/admin/doctors?limit=0',
      '/api/admin/doctors?limit=51',
      '/api/admin/doctors?limit=abc',
      '/api/admin/doctors?limit=1.5',
      '/api/admin/doctors?verificationStatus=unknown',
      '/api/admin/doctors?consultationType=phone',
      '/api/admin/doctors?isActive=maybe',
      `/api/admin/doctors?search=${'a'.repeat(101)}`,
      '/api/admin/doctors?unknown=value',
    ];
    for (const path of doctorInvalid) {
      expect((await adminGet(path)).status, path).toBe(400);
    }

    const departmentInvalid = [
      '/api/admin/departments?page=0',
      '/api/admin/departments?limit=51',
      '/api/admin/departments?isActive=yes',
      '/api/admin/departments?unknown=value',
    ];
    for (const path of departmentInvalid) {
      expect((await adminGet(path)).status, path).toBe(400);
    }

    const appointmentInvalid = [
      '/api/admin/appointments?limit=51',
      '/api/admin/appointments?status=unknown',
      '/api/admin/appointments?paymentStatus=unknown',
      '/api/admin/appointments?from=not-a-date',
      '/api/admin/appointments?to=2026-02-31',
      '/api/admin/appointments?from=2026-11-10&to=2026-11-01',
      '/api/admin/appointments?from=2026-11-10T12:00:00Z&to=2026-11-10T11:00:00Z',
      '/api/admin/appointments?sortBy=patientName',
      '/api/admin/appointments?sortOrder=ascending',
      '/api/admin/appointments?unknown=value',
    ];
    for (const path of appointmentInvalid) {
      expect((await adminGet(path)).status, path).toBe(400);
    }

    const userInvalid = [
      '/api/users/admin/list?page=0',
      '/api/users/admin/list?limit=51',
      '/api/users/admin/list?role=superadmin',
      '/api/users/admin/list?emailVerified=yes',
      '/api/users/admin/list?verificationStatus=approved',
      '/api/users/admin/list?unknown=value',
    ];
    for (const path of userInvalid) {
      expect((await adminGet(path)).status, path).toBe(400);
    }
  });

  it('Returns empty results and zero pagination metadata when no records match', async () => {
    const noMatchChecks = [
      '/api/admin/doctors?search=NoSuchDoctor',
      '/api/admin/departments?search=NoSuchDepartment',
      '/api/admin/appointments?patient=NoSuchPatient',
      '/api/users/admin/list?search=NoSuchUser',
    ];
    for (const path of noMatchChecks) {
      const res = await fetch(`${baseUrl}${path}`, { headers: { Cookie: adminCookie } });
      expect(res.status).toBe(200);
      const json = (await res.json()) as ListResponse<unknown>;
      expect(json.data).toEqual([]);
      expect(json.pagination).toEqual({
        page: 1,
        limit: 10,
        total: 0,
        totalPages: 0,
        hasNextPage: false,
        hasPreviousPage: false,
      });
    }
  });

  it('Creates the justified indexes for admin list query patterns', async () => {
    const doctorIndexes = await DoctorProfile.collection.indexes();
    expect(hasIndex(doctorIndexes, { createdAt: -1, _id: -1 })).toBe(true);
    expect(hasIndex(doctorIndexes, { verificationStatus: 1, createdAt: -1, _id: -1 })).toBe(true);

    const departmentIndexes = await Department.collection.indexes();
    expect(hasIndex(departmentIndexes, { isActive: 1, name: 1, _id: 1 })).toBe(true);

    const appointmentIndexes = await Appointment.collection.indexes();
    expect(hasIndex(appointmentIndexes, { createdAt: -1, _id: -1 })).toBe(true);
    expect(hasIndex(appointmentIndexes, { status: 1, slotStart: 1, _id: 1 })).toBe(true);
    expect(hasIndex(appointmentIndexes, { paymentStatus: 1, slotStart: 1, _id: 1 })).toBe(true);

    const userIndexes = await db.collection('user').indexes();
    expect(
      userIndexes.some((index) => index.name === 'admin_user_createdAt_desc_id_desc'),
    ).toBe(true);
    expect(
      userIndexes.some((index) => index.name === 'admin_user_role_createdAt_desc_id_desc'),
    ).toBe(true);
  });

  it('Preserves admin management actions and existing analytics endpoints', async () => {
    // Existing doctor verification action.
    const pendingDoctorRes = await fetch(
      `${baseUrl}/api/admin/doctors?search=Karim&verificationStatus=pending`,
      { headers: { Cookie: adminCookie } },
    );
    const pendingDoctorJson = (await pendingDoctorRes.json()) as ListResponse<{ _id: string }>;
    expect(pendingDoctorJson.data).toHaveLength(1);
    const pendingDoctorId = pendingDoctorJson.data[0]._id;

    const verifyRes = await fetch(`${baseUrl}/api/admin/doctors/${pendingDoctorId}/verify`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ verificationStatus: 'verified' }),
    });
    expect(verifyRes.status).toBe(200);
    const verifiedRes = await fetch(`${baseUrl}/api/admin/doctors?search=Karim`, {
      headers: { Cookie: adminCookie },
    });
    const verifiedJson = (await verifiedRes.json()) as ListResponse<{
      verificationStatus: string;
    }>;
    expect(verifiedJson.data[0].verificationStatus).toBe('verified');

    // Existing create and update department actions.
    const createDeptRes = await fetch(`${baseUrl}/api/admin/departments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Endocrinology',
        description: 'Hormone and metabolic disorder consultations for test coverage.',
        iconName: 'stethoscope',
        isActive: true,
      }),
    });
    expect(createDeptRes.status).toBe(201);
    const createdDeptJson = (await createDeptRes.json()) as { data: { _id: string } };

    const toggleRes = await fetch(
      `${baseUrl}/api/admin/departments/${createdDeptJson.data._id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ isActive: false }),
      },
    );
    expect(toggleRes.status).toBe(200);

    const deptFilterRes = await fetch(
      `${baseUrl}/api/admin/departments?search=Endocrinology&isActive=false`,
      { headers: { Cookie: adminCookie } },
    );
    const deptFilterJson = (await deptFilterRes.json()) as ListResponse<{
      name: string;
      isActive: boolean;
    }>;
    expect(deptFilterJson.data).toHaveLength(1);
    expect(deptFilterJson.data[0]).toMatchObject({ name: 'Endocrinology', isActive: false });

    // Existing admin appointment cancellation action.
    const confirmedRes = await fetch(
      `${baseUrl}/api/admin/appointments?status=confirmed&limit=1`,
      { headers: { Cookie: adminCookie } },
    );
    const confirmedJson = (await confirmedRes.json()) as ListResponse<{ _id: string }>;
    const appointmentId = confirmedJson.data[0]._id;
    const cancelRes = await fetch(`${baseUrl}/api/appointments/${appointmentId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelledApptRes = await fetch(`${baseUrl}/api/appointments/${appointmentId}`, {
      headers: { Cookie: adminCookie },
    });
    const cancelledApptJson = (await cancelledApptRes.json()) as {
      data: { status: string };
    };
    expect(cancelledApptJson.data.status).toBe('cancelled');

    // Existing analytics endpoints still work after list/action changes.
    const adminAnalyticsRes = await fetch(`${baseUrl}/api/analytics/admin`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminAnalyticsRes.status).toBe(200);
    const adminAnalyticsJson = (await adminAnalyticsRes.json()) as {
      success: boolean;
      data: {
        appointments: { total: number; cancelled: number };
        doctors: { total: number };
      };
    };
    expect(adminAnalyticsJson.success).toBe(true);
    expect(adminAnalyticsJson.data.appointments.total).toBe(12);
    expect(adminAnalyticsJson.data.appointments.cancelled).toBe(3);
    expect(adminAnalyticsJson.data.doctors.total).toBe(12);

    const operatorAnalyticsRes = await fetch(`${baseUrl}/api/analytics/operator`, {
      headers: { Cookie: operatorCookie },
    });
    expect(operatorAnalyticsRes.status).toBe(200);
    const operatorAnalyticsJson = (await operatorAnalyticsRes.json()) as {
      success: boolean;
      data: {
        totalRevenue: number;
        paidPayments: number;
        monthlyRevenue: unknown[];
        monthlyAppointments: unknown[];
      };
    };
    expect(operatorAnalyticsJson.success).toBe(true);
    expect(operatorAnalyticsJson.data.totalRevenue).toBe(0);
    expect(operatorAnalyticsJson.data.paidPayments).toBe(0);
    expect(Array.isArray(operatorAnalyticsJson.data.monthlyRevenue)).toBe(true);
    expect(Array.isArray(operatorAnalyticsJson.data.monthlyAppointments)).toBe(true);
  });

  it('Handles completely empty doctor, department, and appointment collections', async () => {
    await Payment.deleteMany({});
    await Appointment.deleteMany({});
    await DoctorProfile.deleteMany({});
    await Department.deleteMany({});

    const endpoints = [
      '/api/admin/doctors',
      '/api/admin/departments',
      '/api/admin/appointments',
    ];
    for (const endpoint of endpoints) {
      const res = await fetch(`${baseUrl}${endpoint}`, { headers: { Cookie: adminCookie } });
      expect(res.status).toBe(200);
      const json = (await res.json()) as ListResponse<unknown>;
      expect(json.data).toEqual([]);
      expect(json.pagination).toEqual({
        page: 1,
        limit: 10,
        total: 0,
        totalPages: 0,
        hasNextPage: false,
        hasPreviousPage: false,
      });
    }
  });
});
