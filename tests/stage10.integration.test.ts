import 'dotenv/config';
import type { Server } from 'node:http';
import type Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment } from '../src/modules/appointments/appointment.model.js';
import { DoctorAvailability } from '../src/modules/availability/availability.model.js';
import { Department } from '../src/modules/departments/department.model.js';
import { DoctorProfile } from '../src/modules/doctors/doctor.model.js';
import { Payment, WebhookEvent } from '../src/modules/payments/payment.model.js';
import type { StripeGateway } from '../src/modules/payments/stripe.service.js';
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

function extractPdfText(buf: Buffer): string {
  const raw = buf.toString('latin1');
  const lines: string[] = [];
  const tjMatches = raw.match(/\[[^\]]*\]\s*TJ/g) ?? [];
  for (const tj of tjMatches) {
    const hexParts = tj.match(/<([0-9a-fA-F]+)>/g) ?? [];
    const decoded = hexParts
      .map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1'))
      .join('');
    if (decoded) lines.push(decoded);
  }
  return lines.join('\n');
}

describe('Stage 10 — Downloadable PDF Consultation Invoices', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';
  let adminCookie = '';
  let doctorId = '';
  let paidApptId = '';
  let unpaidApptId = '';
  let pendingPayApptId = '';
  let cancelledPaidApptId = '';
  let sessionCounter = 0;

  const mockStripeGateway: StripeGateway = {
    async createCheckoutSession() {
      sessionCounter += 1;
      return {
        sessionId: `cs_inv_mock_${sessionCounter}`,
        url: `https://checkout.stripe.com/pay/cs_inv_mock_${sessionCounter}`,
        paymentIntentId: `pi_inv_mock_${sessionCounter}`,
      };
    },
    constructWebhookEvent(rawBody, signature) {
      if (signature !== 'valid_test_sig') {
        throw new Error('Invalid Stripe webhook signature.');
      }
      return JSON.parse(rawBody.toString('utf8')) as Stripe.Event;
    },
  };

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
    await WebhookEvent.deleteMany({});
    await Appointment.syncIndexes();
    await Payment.syncIndexes();

    auth = createAuth(conn.db, conn.client);
    const app = createApp(auth, conn.db, { stripeGateway: mockStripeGateway });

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
      name: 'Stage10 Admin',
      email: 'admin10@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin10@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S10 One',
        email: 'p1_s10@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S10 Two',
        email: 'p2_s10@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S10 Invoice',
        email: 'doc_s10@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operatorCookie = extractCookieHeader(op);

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        fullName: 'Dr. S10 Invoice',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 12,
        registrationNumber: 'BMDC-10010',
        consultationFee: 1500,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
        bio: 'Senior cardiologist.',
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

    const book = async (slotStart: string) => {
      const r = await fetch(`${baseUrl}/api/appointments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
        body: JSON.stringify({
          doctorId,
          slotStart,
          consultationType: 'online',
          symptoms: 'Cardiac follow-up check.',
        }),
      });
      return ((await r.json()) as { data: { _id: string } }).data._id;
    };

    paidApptId = await book(slots[0].startTime);
    unpaidApptId = await book(slots[1].startTime);
    pendingPayApptId = await book(slots[2].startTime);
    cancelledPaidApptId = await book(slots[3].startTime);

    // Pay paidApptId via checkout + webhook
    await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: paidApptId }),
    });
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify({
        id: 'evt_s10_paid_1',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_inv_mock_1',
            payment_status: 'paid',
            payment_intent: 'pi_inv_mock_1',
            metadata: { appointmentId: paidApptId },
          },
        },
      }),
    });

    // Pending payment on pendingPayApptId
    await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: pendingPayApptId }),
    });

    // Pay cancelledPaidApptId, then cancel appointment
    await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: cancelledPaidApptId }),
    });
    await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify({
        id: 'evt_s10_paid_3',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_inv_mock_3',
            payment_status: 'paid',
            payment_intent: 'pi_inv_mock_3',
            metadata: { appointmentId: cancelledPaidApptId },
          },
        },
      }),
    });
    await fetch(`${baseUrl}/api/appointments/${cancelledPaidApptId}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient1Cookie },
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces authentication, patient role, ownership, and rejects invalid/unpaid/pending/cancelled states', async () => {
    // 2. Unauthenticated -> 401
    expect(
      (await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`)).status,
    ).toBe(401);

    // 10. Operator & Admin -> 403
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
          headers: { Cookie: operatorCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(403);

    // 3. Another patient -> 403
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
          headers: { Cookie: patient2Cookie },
        })
      ).status,
    ).toBe(403);

    // 7. Invalid appointment ID -> 400
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/not-an-id/invoice`, {
          headers: { Cookie: patient1Cookie },
        })
      ).status,
    ).toBe(400);

    // 4. Unpaid appointment -> 400
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${unpaidApptId}/invoice`, {
          headers: { Cookie: patient1Cookie },
        })
      ).status,
    ).toBe(400);

    // 5. Pending payment -> 400
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${pendingPayApptId}/invoice`, {
          headers: { Cookie: patient1Cookie },
        })
      ).status,
    ).toBe(400);

    // 6. Cancelled appointment -> 400
    expect(
      (
        await fetch(`${baseUrl}/api/payments/appointment/${cancelledPaidApptId}/invoice`, {
          headers: { Cookie: patient1Cookie },
        })
      ).status,
    ).toBe(400);
  });

  it('Generates a valid PDF invoice, persists immutable snapshot, and handles concurrent downloads', async () => {
    const [res1, resConcurrent] = await Promise.all([
      fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
        headers: { Cookie: patient1Cookie },
      }),
      fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
        headers: { Cookie: patient1Cookie },
      }),
    ]);

    expect(res1.status).toBe(200);
    expect(resConcurrent.status).toBe(200);
    expect(res1.headers.get('content-type')).toContain('application/pdf');
    const disposition1 = res1.headers.get('content-disposition') ?? '';
    expect(disposition1).toContain('attachment; filename="medibridge-invoice-INV-');
    expect(resConcurrent.headers.get('content-disposition')).toBe(disposition1);

    const buf1 = Buffer.from(await res1.arrayBuffer());
    expect(buf1.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    const pdfText1 = extractPdfText(buf1);
    expect(pdfText1).toContain('Patient S10 One');
    expect(pdfText1).toContain('Dr. S10 Invoice');
    expect(pdfText1).toContain('BMDC-10010');
    expect(pdfText1).toContain('Metro Heart');
    expect(pdfText1).toContain('Consultation Fee: BDT 1,500.00');
    expect(pdfText1).toContain('Total Paid: BDT 1,500.00');
    expect(pdfText1).toContain('Payment Status: PAID');
    expect(pdfText1).toContain('pi_inv_mock_1');

    // Verify snapshot was persisted on Payment
    const storedPayment = await Payment.findOne({ appointmentId: paidApptId }).lean();
    expect(storedPayment?.invoiceSnapshot).toBeDefined();
    expect(storedPayment?.invoiceSnapshot?.doctorRegistrationNumber).toBe('BMDC-10010');

    // Mutate DoctorProfile after invoice generation; PDF must remain immutable
    await DoctorProfile.updateOne(
      { _id: doctorId },
      {
        $set: {
          fullName: 'Dr. Changed Name',
          registrationNumber: 'BMDC-99999',
          clinicName: 'Changed Clinic',
          location: 'Chattogram',
        },
      },
    );

    const res2 = await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('content-disposition')).toBe(disposition1);
    const pdfText2 = extractPdfText(Buffer.from(await res2.arrayBuffer()));
    expect(pdfText2).toContain('Dr. S10 Invoice');
    expect(pdfText2).toContain('BMDC-10010');
    expect(pdfText2).toContain('Metro Heart');
    expect(pdfText2).not.toContain('Dr. Changed Name');
    expect(pdfText2).not.toContain('BMDC-99999');
  });

  it('Handles legacy payment without snapshot and missing doctor registrationNumber safely', async () => {
    await Payment.updateOne(
      { appointmentId: paidApptId },
      { $unset: { invoiceSnapshot: 1 } },
    );
    await DoctorProfile.updateOne(
      { _id: doctorId },
      { $unset: { registrationNumber: 1 } },
    );

    const res = await fetch(`${baseUrl}/api/payments/appointment/${paidApptId}/invoice`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(res.status).toBe(200);
    const pdfText = extractPdfText(Buffer.from(await res.arrayBuffer()));
    expect(pdfText).toContain('Registration Number: Not provided');
  });
});
