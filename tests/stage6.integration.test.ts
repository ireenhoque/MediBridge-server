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

describe('Stage 6 — Stripe Payments, Checkout & Webhooks', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';
  let adminCookie = '';
  let appointment1Id = '';
  let appointment2Id = '';
  let appointment3Id = '';
  let lastCreatedAmountMinor = 0;
  let sessionCounter = 0;

  const mockStripeGateway: StripeGateway = {
    async createCheckoutSession(input) {
      sessionCounter += 1;
      lastCreatedAmountMinor = input.amountMinor;
      return {
        sessionId: `cs_test_mock_${sessionCounter}`,
        url: `https://checkout.stripe.com/pay/cs_test_mock_${sessionCounter}`,
        paymentIntentId: `pi_test_mock_${sessionCounter}`,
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
    await WebhookEvent.syncIndexes();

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
      name: 'Stage6 Admin',
      email: 'admin6@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin6@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S6 One',
        email: 'p1_s6@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S6 Two',
        email: 'p2_s6@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S6 Cardiology',
        email: 'doc_s6@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operatorCookie = extractCookieHeader(op);

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        fullName: 'Dr. S6 Cardiology',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 10,
        registrationNumber: 'BMDC-6001',
        consultationFee: 1200,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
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
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        timezone: 'UTC',
        weeklySchedule: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          isWorking: true,
          startTime: '09:00',
          endTime: '12:00',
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
          symptoms: 'Chest discomfort during walking.',
        }),
      });
      return ((await r.json()) as { data: { _id: string } }).data._id;
    };

    appointment1Id = await book(slots[0].startTime);
    appointment2Id = await book(slots[1].startTime);
    appointment3Id = await book(slots[2].startTime);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('Enforces checkout authorization, ownership, server-derived amount, and duplicate checkout prevention', async () => {
    // Unauthenticated rejected
    const unauthRes = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appointmentId: appointment1Id }),
    });
    expect(unauthRes.status).toBe(401);

    // Operator rejected (patient only)
    const opRes = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({ appointmentId: appointment1Id }),
    });
    expect(opRes.status).toBe(403);

    // Another patient rejected
    const p2Res = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient2Cookie },
      body: JSON.stringify({ appointmentId: appointment1Id }),
    });
    expect(p2Res.status).toBe(403);

    // Valid checkout derives fee from server (1200 -> 120000 minor units), ignoring client amount
    const okRes = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment1Id, amount: 1 }),
    });
    expect(okRes.status).toBe(201);
    const okJson = (await okRes.json()) as {
      data: { paymentId: string; sessionId: string; checkoutUrl: string };
    };
    expect(okJson.data.checkoutUrl).toContain('cs_test_mock_');
    expect(lastCreatedAmountMinor).toBe(120000);

    // Duplicate checkout for same appointment rejected with 409
    const dupRes = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment1Id }),
    });
    expect(dupRes.status).toBe(409);
  });

  it('Rejects invalid webhook signatures and processes checkout.session.completed idempotently', async () => {
    const invalidSig = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'bad_sig' },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    });
    expect(invalidSig.status).toBe(400);

    const eventPayload = {
      id: 'evt_test_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_mock_1',
          payment_status: 'paid',
          payment_intent: 'pi_test_mock_1',
          metadata: { appointmentId: appointment1Id },
        },
      },
    };

    const hook1 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify(eventPayload),
    });
    expect(hook1.status).toBe(200);

    // Duplicate webhook delivery is safe and idempotent
    const hook2 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify(eventPayload),
    });
    expect(hook2.status).toBe(200);

    // Verify appointment paymentStatus is paid while appointment.status stays pending
    const apptRes = await fetch(`${baseUrl}/api/appointments/${appointment1Id}`, {
      headers: { Cookie: patient1Cookie },
    });
    const apptJson = (await apptRes.json()) as {
      data: { status: string; paymentStatus: string };
    };
    expect(apptJson.data.paymentStatus).toBe('paid');
    expect(apptJson.data.status).toBe('pending');
  });

  it('Handles expired checkout sessions and failed payment intents', async () => {
    // Appointment 2 -> expired session
    await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment2Id }),
    });

    const expireRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify({
        id: 'evt_expire_2',
        type: 'checkout.session.expired',
        data: { object: { id: 'cs_test_mock_2' } },
      }),
    });
    expect(expireRes.status).toBe(200);

    const p2Record = await Payment.findOne({ stripeSessionId: 'cs_test_mock_2' }).lean();
    expect(p2Record?.status).toBe('cancelled');

    // Appointment 3 -> payment_intent.payment_failed
    await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment3Id }),
    });

    const failRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify({
        id: 'evt_fail_3',
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_test_mock_3',
            last_payment_error: { message: 'Insufficient funds' },
            metadata: { appointmentId: appointment3Id },
          },
        },
      }),
    });
    expect(failRes.status).toBe(200);

    const appt3Res = await fetch(`${baseUrl}/api/appointments/${appointment3Id}`, {
      headers: { Cookie: patient1Cookie },
    });
    const appt3Json = (await appt3Res.json()) as { data: { paymentStatus: string } };
    expect(appt3Json.data.paymentStatus).toBe('failed');
  });

  it('Enforces ownership on GET /api/payments/my and GET /api/payments/:id', async () => {
    const p1History = await fetch(`${baseUrl}/api/payments/my`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(p1History.status).toBe(200);
    const p1Json = (await p1History.json()) as { data: Array<{ _id: string }> };
    expect(p1Json.data.length).toBe(3);

    const p2History = await fetch(`${baseUrl}/api/payments/my`, {
      headers: { Cookie: patient2Cookie },
    });
    const p2Json = (await p2History.json()) as { data: unknown[] };
    expect(p2Json.data).toHaveLength(0);

    const forbiddenDetail = await fetch(`${baseUrl}/api/payments/${p1Json.data[0]._id}`, {
      headers: { Cookie: patient2Cookie },
    });
    expect(forbiddenDetail.status).toBe(403);
  });

  it('Prevents overwriting paid payments and blocks checkout for paid or cancelled appointments', async () => {
    // Late payment_intent.payment_failed cannot overwrite already-paid appointment1
    const lateFail = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_test_sig' },
      body: JSON.stringify({
        id: 'evt_late_fail_1',
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_test_mock_1',
            last_payment_error: { message: 'Late failure' },
            metadata: { appointmentId: appointment1Id },
          },
        },
      }),
    });
    expect(lateFail.status).toBe(200);

    const appt1 = await Appointment.findById(appointment1Id).lean();
    expect(appt1?.paymentStatus).toBe('paid');

    // Paid appointment cannot be charged again
    const paidCheckout = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment1Id }),
    });
    expect(paidCheckout.status).toBe(409);

    // Cancel appointment2 and verify checkout is rejected
    await fetch(`${baseUrl}/api/appointments/${appointment2Id}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient1Cookie },
    });
    const cancelledCheckout = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: patient1Cookie },
      body: JSON.stringify({ appointmentId: appointment2Id }),
    });
    expect(cancelledCheckout.status).toBe(400);

    // Verify webhook event IDs were persisted
    const storedEvent = await WebhookEvent.findOne({ eventId: 'evt_test_1' }).lean();
    expect(storedEvent).not.toBeNull();
  });
});
