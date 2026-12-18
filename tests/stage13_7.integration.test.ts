import 'dotenv/config';
import type { Server } from 'node:http';
import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuth, type AuthInstance } from '../src/config/auth.js';
import { closeDatabase, connectDatabase } from '../src/config/database.js';
import { Appointment, type AppointmentStatus, type PaymentStatus } from '../src/modules/appointments/appointment.model.js';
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

interface MockSession {
  id: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: string;
  expiresAt: number;
  paymentIntentId: string;
  appointmentId?: string;
  url: string;
}

describe('Stage 13.7 — Stripe Checkout & Payment Lifecycle Corrections', () => {
  let server: Server | undefined;
  let baseUrl = '';
  let auth: AuthInstance;
  let db: Awaited<ReturnType<typeof connectDatabase>>['db'];

  let patient1Cookie = '';
  let patient2Cookie = '';
  let operatorCookie = '';
  let adminCookie = '';
  let patient1Id = '';
  let patient2Id = '';
  let doctorId = '';
  let doctorUserId = '';

  let sessionCounter = 0;
  let createCalls = 0;
  let createDelayMs = 0;
  let eventCounter = 0;
  const expireCalls: string[] = [];
  let appointmentSlotCounter = 0;
  const baseSlotMs = Date.now() + 14 * 24 * 60 * 60 * 1000;
  const sessions = new Map<string, MockSession>();

  function markSessionPaid(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) {
      session.status = 'complete';
      session.paymentStatus = 'paid';
    }
  }

  function markSessionExpired(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) {
      session.status = 'expired';
      session.paymentStatus = 'unpaid';
    }
  }

  const mockStripeGateway: StripeGateway = {
    async createCheckoutSession(input) {
      createCalls += 1;
      if (createDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, createDelayMs));
      }
      sessionCounter += 1;
      const sessionId = `cs_s137_${sessionCounter}`;
      const paymentIntentId = `pi_s137_${sessionCounter}`;
      sessions.set(sessionId, {
        id: sessionId,
        status: 'open',
        paymentStatus: 'unpaid',
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        paymentIntentId,
        appointmentId: input.appointmentId,
        url: `https://checkout.stripe.com/pay/${sessionId}`,
      });
      return {
        sessionId,
        url: `https://checkout.stripe.com/pay/${sessionId}`,
        paymentIntentId,
      };
    },
    async retrieveCheckoutSession(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) {
        const error = new Error('No such checkout session.');
        Object.assign(error, { code: 'resource_missing', statusCode: 404 });
        throw error;
      }
      return {
        id: session.id,
        status: session.status,
        paymentStatus: session.paymentStatus,
        expiresAt: session.expiresAt,
      };
    },
    async expireCheckoutSession(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) {
        const error = new Error('No such checkout session.');
        Object.assign(error, { code: 'resource_missing', statusCode: 404 });
        throw error;
      }
      if (session.status === 'complete') {
        const error = new Error('Checkout session cannot be expired because it is complete.');
        Object.assign(error, { code: 'checkout_session_not_open', statusCode: 400 });
        throw error;
      }
      if (session.status === 'open') {
        session.status = 'expired';
        session.paymentStatus = 'unpaid';
        expireCalls.push(sessionId);
      }
      return {
        id: session.id,
        status: session.status,
        paymentStatus: session.paymentStatus,
        expiresAt: session.expiresAt,
      };
    },
    constructWebhookEvent(rawBody, signature) {
      if (signature !== 'valid_test_sig') {
        throw new Error('Invalid Stripe webhook signature.');
      }
      return JSON.parse(rawBody.toString('utf8')) as Stripe.Event;
    },
  };

  async function getUserId(cookie: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/get-session`, {
      headers: { Cookie: cookie },
    });
    const json = (await res.json()) as { user?: { id?: string } };
    if (!json.user?.id) throw new Error('Unable to read authenticated user ID.');
    return json.user.id;
  }

  function createCheckout(appointmentId: string, cookie = patient1Cookie) {
    return fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ appointmentId }),
    });
  }

  function sendWebhook(event: Record<string, unknown>, signature = 'valid_test_sig') {
    return fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(signature ? { 'stripe-signature': signature } : {}),
      },
      body: JSON.stringify(event),
    });
  }

  function sendCompletedWebhook(
    sessionId: string,
    appointmentId: string,
    paymentIntentId: string,
    eventId = `evt_s137_${++eventCounter}`,
  ) {
    return sendWebhook({
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: sessionId,
          payment_status: 'paid',
          payment_intent: paymentIntentId,
          metadata: { appointmentId },
        },
      },
    });
  }

  function sendExpiredWebhook(
    sessionId: string,
    eventId = `evt_s137_${++eventCounter}`,
  ) {
    return sendWebhook({
      id: eventId,
      type: 'checkout.session.expired',
      data: { object: { id: sessionId } },
    });
  }

  function sendFailedWebhook(
    paymentIntentId: string,
    appointmentId: string,
    message = 'Insufficient funds',
    eventId = `evt_s137_${++eventCounter}`,
  ) {
    return sendWebhook({
      id: eventId,
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: paymentIntentId,
          last_payment_error: { message },
          metadata: { appointmentId },
        },
      },
    });
  }

  async function createTestAppointment(
    overrides: Partial<{
      patientId: string;
      patientName: string;
      patientEmail: string;
      status: AppointmentStatus;
      paymentStatus: PaymentStatus;
    }> = {},
  ) {
    appointmentSlotCounter += 1;
    const uniqueSlotStart = new Date(baseSlotMs + appointmentSlotCounter * 30 * 60 * 1000);
    return Appointment.create({
      patientId: patient1Id,
      patientName: 'Patient S137 One',
      patientEmail: 'p1_s137@medibridge.demo',
      doctorId,
      doctorUserId,
      doctorName: 'Dr. S137 Payments',
      departmentSlug: 'cardiology',
      slotStart: uniqueSlotStart,
      slotEnd: new Date(uniqueSlotStart.getTime() + 30 * 60 * 1000),
      consultationType: 'online',
      consultationFee: 1500,
      symptoms: 'Payment lifecycle integration test.',
      status: 'pending',
      paymentStatus: 'pending',
      ...overrides,
    });
  }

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
      name: 'Stage137 Admin',
      email: 'admin137@medibridge.demo',
      password: 'AdminPassword1',
      auth,
      db,
    });
    await seedDepartments();

    const adminLogin = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin137@medibridge.demo', password: 'AdminPassword1' }),
    });
    adminCookie = extractCookieHeader(adminLogin);

    const p1 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S137 One',
        email: 'p1_s137@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient1Cookie = extractCookieHeader(p1);

    const p2 = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Patient S137 Two',
        email: 'p2_s137@medibridge.demo',
        password: 'PatientPassword1',
        role: 'patient',
      }),
    });
    patient2Cookie = extractCookieHeader(p2);

    const op = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dr. S137 Payments',
        email: 'doc_s137@medibridge.demo',
        password: 'DoctorPassword1',
        role: 'operator',
      }),
    });
    operatorCookie = extractCookieHeader(op);

    patient1Id = await getUserId(patient1Cookie);
    patient2Id = await getUserId(patient2Cookie);
    doctorUserId = await getUserId(operatorCookie);

    const docRes = await fetch(`${baseUrl}/api/doctors/me`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: operatorCookie },
      body: JSON.stringify({
        fullName: 'Dr. S137 Payments',
        departmentSlug: 'cardiology',
        specialty: 'Cardiology',
        qualifications: 'MBBS, MD',
        experienceYears: 10,
        registrationNumber: 'BMDC-13701',
        consultationFee: 1500,
        location: 'Dhaka',
        clinicName: 'Metro Heart',
        bio: 'Cardiology specialist.',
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
  });

  beforeEach(async () => {
    await Appointment.deleteMany({});
    await Payment.deleteMany({});
    await WebhookEvent.deleteMany({});
    sessions.clear();
    expireCalls.length = 0;
    sessionCounter = 0;
    createCalls = 0;
    createDelayMs = 0;
    eventCounter = 0;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await closeDatabase().catch(() => undefined);
  });

  it('1. Creates a valid first checkout session with server-derived amount', async () => {
    const appt = await createTestAppointment();
    const res = await createCheckout(appt._id.toString());
    expect(res.status).toBe(201);
    const json = (await res.json()) as {
      data: { paymentId: string; sessionId: string; checkoutUrl: string };
    };
    expect(json.data.sessionId).toBe('cs_s137_1');
    expect(json.data.checkoutUrl).toContain('cs_s137_1');
    expect(createCalls).toBe(1);

    const payment = await Payment.findOne({ appointmentId: appt._id }).lean();
    expect(String(payment?._id)).toBe(json.data.paymentId);
    expect(payment?.status).toBe('pending');
    expect(payment?.stripeSessionId).toBe('cs_s137_1');
    expect(payment?.stripePaymentIntentId).toBe('pi_s137_1');
    expect(payment?.amount).toBe(1500);
    expect(payment?.amountMinor).toBe(150000);
  });

  it('2. Rejects a repeated request while an existing Checkout Session is active', async () => {
    const appt = await createTestAppointment();
    const first = await createCheckout(appt._id.toString());
    expect(first.status).toBe(201);

    const second = await createCheckout(appt._id.toString());
    expect(second.status).toBe(409);
    const json = (await second.json()) as { message: string };
    expect(json.message.toLowerCase()).toContain('active');
    expect(createCalls).toBe(1);
    expect(await Payment.countDocuments({ appointmentId: appt._id })).toBe(1);
  });

  it('3. Allows a retry after the previous Checkout Session is confirmed expired', async () => {
    const appt = await createTestAppointment();
    const first = await createCheckout(appt._id.toString());
    expect(first.status).toBe(201);
    const firstJson = (await first.json()) as { data: { sessionId: string } };

    markSessionExpired(firstJson.data.sessionId);
    const retry = await createCheckout(appt._id.toString());
    expect(retry.status).toBe(201);
    expect(createCalls).toBe(2);

    const payments = await Payment.find({ appointmentId: appt._id })
      .sort({ createdAt: 1 })
      .lean();
    expect(payments).toHaveLength(2);
    expect(payments[0].status).toBe('cancelled');
    expect(payments[0].failureReason).toBe('Checkout session expired.');
    expect(payments[1].status).toBe('pending');
    expect(payments[1].stripeSessionId).not.toBe(firstJson.data.sessionId);

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.paymentStatus).toBe('pending');
  });

  it('4. Rejects a retry for a cancelled appointment without creating a session', async () => {
    const appt = await createTestAppointment({ status: 'cancelled' });
    const res = await createCheckout(appt._id.toString());
    expect(res.status).toBe(400);
    expect(createCalls).toBe(0);
    expect(await Payment.countDocuments({ appointmentId: appt._id })).toBe(0);
  });

  it("5. Rejects an attempt to pay for another patient's appointment", async () => {
    const appt = await createTestAppointment({ patientId: patient1Id });
    expect(patient2Id).not.toBe(patient1Id);

    const res = await createCheckout(appt._id.toString(), patient2Cookie);
    expect(res.status).toBe(403);
    expect(createCalls).toBe(0);
    expect(await Payment.countDocuments({ appointmentId: appt._id })).toBe(0);

    const unauth = await fetch(`${baseUrl}/api/payments/checkout-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appointmentId: appt._id.toString() }),
    });
    expect(unauth.status).toBe(401);
  });

  it('6. Prevents duplicate successful payments for an already-paid appointment', async () => {
    const appt = await createTestAppointment({ paymentStatus: 'pending' });
    await Payment.create({
      appointmentId: appt._id,
      patientId: patient1Id,
      doctorId,
      doctorName: 'Dr. S137 Payments',
      stripeSessionId: 'cs_s137_paid_existing',
      stripePaymentIntentId: 'pi_s137_paid_existing',
      amount: 1500,
      amountMinor: 150000,
      currency: 'bdt',
      status: 'paid',
      paidAt: new Date(),
    });

    const res = await createCheckout(appt._id.toString());
    expect(res.status).toBe(409);
    expect(createCalls).toBe(0);
    const payments = await Payment.find({ appointmentId: appt._id }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe('paid');
  });

  it('7. Serializes concurrent checkout-initiation requests to one active session', async () => {
    const appt = await createTestAppointment();
    createDelayMs = 80;

    const responses = await Promise.all([
      createCheckout(appt._id.toString()),
      createCheckout(appt._id.toString()),
      createCheckout(appt._id.toString()),
    ]);
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409]);
    expect(createCalls).toBe(1);

    const payments = await Payment.find({ appointmentId: appt._id }).lean();
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe('pending');
  });

  it('8. Handles a valid checkout.session.expired webhook', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as { data: { sessionId: string } };
    markSessionExpired(checkoutJson.data.sessionId);

    const res = await sendExpiredWebhook(checkoutJson.data.sessionId);
    expect(res.status).toBe(200);

    const payment = await Payment.findOne({
      stripeSessionId: checkoutJson.data.sessionId,
    }).lean();
    expect(payment?.status).toBe('cancelled');
    expect(payment?.failureReason).toBe('Checkout session expired.');

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.status).toBe('pending');
    expect(refreshed?.paymentStatus).toBe('failed');
  });

  it('9. Handles duplicate expired-session webhook deliveries idempotently', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as { data: { sessionId: string } };
    markSessionExpired(checkoutJson.data.sessionId);

    const eventId = 'evt_s137_duplicate_expired';
    const first = await sendExpiredWebhook(checkoutJson.data.sessionId, eventId);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { received: boolean; duplicate?: boolean }).duplicate).toBeUndefined();

    const second = await sendExpiredWebhook(checkoutJson.data.sessionId, eventId);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { received: boolean; duplicate?: boolean }).duplicate).toBe(true);

    const third = await sendExpiredWebhook(checkoutJson.data.sessionId);
    expect(third.status).toBe(200);

    const payment = await Payment.findOne({
      stripeSessionId: checkoutJson.data.sessionId,
    }).lean();
    expect(payment?.status).toBe('cancelled');
    expect(payment?.failureReason).toBe('Checkout session expired.');
    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.paymentStatus).toBe('failed');

    // Concurrent identical deliveries must be claimed atomically: exactly one
    // handles the event and the other is acknowledged as a duplicate.
    const concurrentAppt = await createTestAppointment();
    const concurrentCheckout = await createCheckout(concurrentAppt._id.toString());
    const concurrentJson = (await concurrentCheckout.json()) as {
      data: { sessionId: string };
    };
    markSessionExpired(concurrentJson.data.sessionId);
    const concurrentEventId = 'evt_s137_concurrent_expired';
    const [concurrentA, concurrentB] = await Promise.all([
      sendExpiredWebhook(concurrentJson.data.sessionId, concurrentEventId),
      sendExpiredWebhook(concurrentJson.data.sessionId, concurrentEventId),
    ]);
    expect(concurrentA.status).toBe(200);
    expect(concurrentB.status).toBe(200);
    const concurrentBodies = (await Promise.all([
      concurrentA.json(),
      concurrentB.json(),
    ])) as Array<{ received: boolean; duplicate?: boolean }>;
    expect(concurrentBodies.filter((body) => body.duplicate === true)).toHaveLength(1);

    const concurrentPayment = await Payment.findOne({
      stripeSessionId: concurrentJson.data.sessionId,
    }).lean();
    expect(concurrentPayment?.status).toBe('cancelled');
    expect(
      await WebhookEvent.countDocuments({
        eventId: concurrentEventId,
      }),
    ).toBe(1);
    expect(await WebhookEvent.countDocuments({ type: 'checkout.session.expired' })).toBe(3);
  });

  it('10. Does not allow an expired event after successful payment to release or overwrite it', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as {
      data: { sessionId: string; paymentIntentId?: string };
    };
    const session = sessions.get(checkoutJson.data.sessionId)!;
    markSessionPaid(session.id);

    const paidRes = await sendCompletedWebhook(
      session.id,
      appt._id.toString(),
      session.paymentIntentId,
    );
    expect(paidRes.status).toBe(200);

    const beforeExpiry = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(beforeExpiry?.status).toBe('paid');
    expect(beforeExpiry?.paidAt).toBeTruthy();

    const expiryRes = await sendExpiredWebhook(session.id);
    expect(expiryRes.status).toBe(200);

    const afterExpiry = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(afterExpiry?.status).toBe('paid');
    expect(afterExpiry?.failureReason).toBeUndefined();
    expect(new Date(afterExpiry!.paidAt!).getTime()).toBe(
      new Date(beforeExpiry!.paidAt!).getTime(),
    );

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.status).toBe('pending');
    expect(refreshed?.paymentStatus).toBe('paid');
  });

  it('11. Processes successful payment after an expired session as paid', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as { data: { sessionId: string } };
    const session = sessions.get(checkoutJson.data.sessionId)!;
    markSessionExpired(session.id);

    expect((await sendExpiredWebhook(session.id)).status).toBe(200);
    const expiredPayment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(expiredPayment?.status).toBe('cancelled');
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('failed');

    markSessionPaid(session.id);
    const completedRes = await sendCompletedWebhook(
      session.id,
      appt._id.toString(),
      session.paymentIntentId,
    );
    expect(completedRes.status).toBe(200);

    const paidPayment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(paidPayment?.status).toBe('paid');
    expect(paidPayment?.failureReason).toBeUndefined();
    expect(paidPayment?.paidAt).toBeTruthy();

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.status).toBe('pending');
    expect(refreshed?.paymentStatus).toBe('paid');
  });

  it('12. Handles payment_intent.payment_failed and allows retry once the session is expired', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as { data: { sessionId: string } };
    const session = sessions.get(checkoutJson.data.sessionId)!;

    const failRes = await sendFailedWebhook(
      session.paymentIntentId,
      appt._id.toString(),
      'Insufficient funds',
    );
    expect(failRes.status).toBe(200);

    const failedPayment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(failedPayment?.status).toBe('failed');
    expect(failedPayment?.failureReason).toBe('Insufficient funds');
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('failed');

    markSessionExpired(session.id);
    const retry = await createCheckout(appt._id.toString());
    expect(retry.status).toBe(201);
    expect(createCalls).toBe(2);
  });

  it('13. Rejects invalid or missing webhook signatures without side effects', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const checkoutJson = (await checkout.json()) as { data: { sessionId: string } };
    const session = sessions.get(checkoutJson.data.sessionId)!;

    const event = {
      id: 'evt_s137_bad_sig',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: session.id,
          payment_status: 'paid',
          payment_intent: session.paymentIntentId,
          metadata: { appointmentId: appt._id.toString() },
        },
      },
    };

    const invalid = await sendWebhook(event, 'bad_signature');
    expect(invalid.status).toBe(400);
    const missing = await sendWebhook(event, '');
    expect(missing.status).toBe(400);

    const payment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(payment?.status).toBe('pending');
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('pending');
    expect(await WebhookEvent.countDocuments({})).toBe(0);
  });

  it('14. Handles out-of-order failed and completed webhook events safely', async () => {
    // Failed arrives first, then completed: final state must be paid.
    const apptFailedFirst = await createTestAppointment();
    const checkout1 = await createCheckout(apptFailedFirst._id.toString());
    const session1 = sessions.get(
      ((await checkout1.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;
    expect(
      (await sendFailedWebhook(session1.paymentIntentId, apptFailedFirst._id.toString())).status,
    ).toBe(200);
    markSessionPaid(session1.id);
    expect(
      (
        await sendCompletedWebhook(
          session1.id,
          apptFailedFirst._id.toString(),
          session1.paymentIntentId,
        )
      ).status,
    ).toBe(200);
    const payment1 = await Payment.findOne({ stripeSessionId: session1.id }).lean();
    expect(payment1?.status).toBe('paid');
    expect(payment1?.failureReason).toBeUndefined();
    expect((await Appointment.findById(apptFailedFirst._id).lean())?.paymentStatus).toBe('paid');

    // Completed arrives first, then a late failed event: paid must remain paid.
    const apptPaidFirst = await createTestAppointment();
    const checkout2 = await createCheckout(apptPaidFirst._id.toString());
    const session2 = sessions.get(
      ((await checkout2.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;
    markSessionPaid(session2.id);
    expect(
      (
        await sendCompletedWebhook(
          session2.id,
          apptPaidFirst._id.toString(),
          session2.paymentIntentId,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await sendFailedWebhook(
          session2.paymentIntentId,
          apptPaidFirst._id.toString(),
          'Late failure',
        )
      ).status,
    ).toBe(200);
    const payment2 = await Payment.findOne({ stripeSessionId: session2.id }).lean();
    expect(payment2?.status).toBe('paid');
    expect(payment2?.failureReason).toBeUndefined();
    expect((await Appointment.findById(apptPaidFirst._id).lean())?.paymentStatus).toBe('paid');
  });

  it('15. Safely ignores missing or unmatched Checkout Sessions in webhooks', async () => {
    const appt = await createTestAppointment();

    const completedUnknown = await sendWebhook({
      id: `evt_s137_${++eventCounter}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_s137_missing',
          payment_status: 'paid',
          payment_intent: 'pi_s137_missing',
          metadata: { appointmentId: appt._id.toString() },
        },
      },
    });
    expect(completedUnknown.status).toBe(200);
    expect(await Payment.countDocuments({})).toBe(0);
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('pending');

    const expiredUnknown = await sendExpiredWebhook('cs_s137_missing_expired');
    expect(expiredUnknown.status).toBe(200);

    const failedUnknown = await sendFailedWebhook(
      'pi_s137_missing_failed',
      appt._id.toString(),
      'Unknown failure',
    );
    expect(failedUnknown.status).toBe(200);
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('pending');

    // A mismatched session ID must not mark a different pending payment as paid.
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;
    const mismatched = await sendCompletedWebhook(
      'cs_s137_wrong_session',
      appt._id.toString(),
      session.paymentIntentId,
    );
    expect(mismatched.status).toBe(200);
    expect((await Payment.findOne({ stripeSessionId: session.id }).lean())?.status).toBe('pending');
    expect((await Appointment.findById(appt._id).lean())?.paymentStatus).toBe('pending');
  });

  it('16. Cancelling an appointment while payment is pending cancels payment and expires checkout', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;

    const cancelRes = await fetch(`${baseUrl}/api/appointments/${appt._id}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient1Cookie },
    });
    expect(cancelRes.status).toBe(200);

    const payment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(payment?.status).toBe('cancelled');
    expect(payment?.failureReason).toBe('Appointment cancelled before payment completed.');
    expect(expireCalls).toContain(session.id);
    expect(sessions.get(session.id)?.status).toBe('expired');
    expect((await Appointment.findById(appt._id).lean())?.status).toBe('cancelled');

    const retry = await createCheckout(appt._id.toString());
    expect(retry.status).toBe(400);
    expect(createCalls).toBe(1);

    // A later expired webhook must not overwrite the cancellation reason.
    expect((await sendExpiredWebhook(session.id)).status).toBe(200);
    const afterWebhook = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(afterWebhook?.status).toBe('cancelled');
    expect(afterWebhook?.failureReason).toBe('Appointment cancelled before payment completed.');
  });

  it('17. Cancelling an appointment after payment succeeds preserves the paid state', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;
    markSessionPaid(session.id);
    expect(
      (await sendCompletedWebhook(session.id, appt._id.toString(), session.paymentIntentId))
        .status,
    ).toBe(200);
    const paidBefore = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(paidBefore?.status).toBe('paid');

    const cancelRes = await fetch(`${baseUrl}/api/appointments/${appt._id}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient1Cookie },
    });
    expect(cancelRes.status).toBe(200);
    expect(expireCalls).not.toContain(session.id);

    const paymentAfter = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(paymentAfter?.status).toBe('paid');
    expect(paymentAfter?.requiresReconciliation).toBeFalsy();
    expect(new Date(paymentAfter!.paidAt!).getTime()).toBe(new Date(paidBefore!.paidAt!).getTime());

    const cancelled = await Appointment.findById(appt._id).lean();
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.paymentStatus).toBe('paid');

    expect((await sendExpiredWebhook(session.id)).status).toBe(200);
    expect((await Payment.findOne({ stripeSessionId: session.id }).lean())?.status).toBe('paid');
    const afterExpiry = await Appointment.findById(appt._id).lean();
    expect(afterExpiry?.status).toBe('cancelled');
    expect(afterExpiry?.paymentStatus).toBe('paid');

    expect((await createCheckout(appt._id.toString())).status).toBe(400);
  });

  it('18. Handles a successful payment event after appointment cancellation explicitly', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;

    // Simulate the session reaching paid state right before cancellation; Stripe
    // cannot expire a completed session, so the local pending payment is cancelled
    // and the later completed webhook must be reconciled explicitly.
    markSessionPaid(session.id);
    const cancelRes = await fetch(`${baseUrl}/api/appointments/${appt._id}/cancel`, {
      method: 'PATCH',
      headers: { Cookie: patient1Cookie },
    });
    expect(cancelRes.status).toBe(200);

    const cancelledPayment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(cancelledPayment?.status).toBe('cancelled');

    const completedRes = await sendCompletedWebhook(
      session.id,
      appt._id.toString(),
      session.paymentIntentId,
    );
    expect(completedRes.status).toBe(200);

    const reconciled = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(reconciled?.status).toBe('paid');
    expect(reconciled?.requiresReconciliation).toBe(true);
    expect(reconciled?.reconciliationReason).toContain('cancelled');
    expect(reconciled?.reconciliationReason).toContain('No automatic refund');

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.status).toBe('cancelled');
    expect(refreshed?.paymentStatus).not.toBe('paid');

    const detailRes = await fetch(`${baseUrl}/api/payments/by-session/${session.id}`, {
      headers: { Cookie: patient1Cookie },
    });
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      data: { requiresReconciliation: boolean; status: string };
    };
    expect(detailJson.data.status).toBe('paid');
    expect(detailJson.data.requiresReconciliation).toBe(true);

    expect((await createCheckout(appt._id.toString())).status).toBe(400);
  });

  it('19. Admin cancellation blocks retries and cancels pending payment/session', async () => {
    const appt = await createTestAppointment({ status: 'confirmed' });
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;

    const adminCancel = await fetch(`${baseUrl}/api/appointments/${appt._id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(adminCancel.status).toBe(200);

    const payment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(payment?.status).toBe('cancelled');
    expect(payment?.failureReason).toBe('Appointment cancelled before payment completed.');
    expect(expireCalls).toContain(session.id);
    expect((await Appointment.findById(appt._id).lean())?.status).toBe('cancelled');

    const retry = await createCheckout(appt._id.toString());
    expect(retry.status).toBe(400);
    expect(createCalls).toBe(1);
  });

  it('20. Never releases or downgrades an already-paid appointment via expiration handling', async () => {
    const appt = await createTestAppointment();
    const checkout = await createCheckout(appt._id.toString());
    const session = sessions.get(
      ((await checkout.json()) as { data: { sessionId: string } }).data.sessionId,
    )!;
    markSessionPaid(session.id);
    expect(
      (await sendCompletedWebhook(session.id, appt._id.toString(), session.paymentIntentId))
        .status,
    ).toBe(200);
    const paidPayment = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(paidPayment?.status).toBe('paid');

    for (let i = 0; i < 2; i += 1) {
      expect((await sendExpiredWebhook(session.id)).status).toBe(200);
    }

    const after = await Payment.findOne({ stripeSessionId: session.id }).lean();
    expect(after?.status).toBe('paid');
    expect(after?.failureReason).toBeUndefined();
    expect(new Date(after!.paidAt!).getTime()).toBe(new Date(paidPayment!.paidAt!).getTime());

    const refreshed = await Appointment.findById(appt._id).lean();
    expect(refreshed?.status).toBe('pending');
    expect(refreshed?.paymentStatus).toBe('paid');

    const checkoutRetry = await createCheckout(appt._id.toString());
    expect(checkoutRetry.status).toBe(409);
    expect(createCalls).toBe(1);
  });
});
