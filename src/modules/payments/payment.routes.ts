import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import type Stripe from 'stripe';
import { env } from '../../config/env.js';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { generateConsultationInvoicePdf } from './invoice.service.js';
import { Payment, WebhookEvent } from './payment.model.js';
import { createCheckoutSessionSchema } from './payment.validation.js';
import type { StripeGateway } from './stripe.service.js';

const PAYABLE_APPOINTMENT_STATUSES = new Set(['pending', 'confirmed']);

function toSafePayment(p: Record<string, unknown>) {
  return {
    _id: String(p._id),
    appointmentId: String(p.appointmentId),
    patientId: String(p.patientId),
    doctorId: String(p.doctorId),
    doctorName: String(p.doctorName),
    stripeSessionId: String(p.stripeSessionId),
    amount: Number(p.amount),
    currency: String(p.currency),
    status: String(p.status),
    paidAt: p.paidAt ?? null,
    failureReason: p.failureReason ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function createStripeWebhookHandler(stripeGateway: StripeGateway): RequestHandler {
  return async (req: Request, res: Response): Promise<void> => {
    const signature = req.headers['stripe-signature'];
    if (typeof signature !== 'string' || !signature) {
      res.status(400).json({ success: false, message: 'Missing Stripe signature header.' });
      return;
    }

    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ success: false, message: 'Raw request body is required.' });
      return;
    }

    let event: Stripe.Event;
    try {
      event = stripeGateway.constructWebhookEvent(req.body, signature);
    } catch (err) {
      res.status(400).json({
        success: false,
        message: err instanceof Error ? err.message : 'Invalid Stripe webhook signature.',
      });
      return;
    }

    try {
      if (event.id) {
        const alreadyProcessed = await WebhookEvent.findOne({ eventId: event.id }).lean();
        if (alreadyProcessed) {
          res.status(200).json({ received: true, duplicate: true });
          return;
        }
      }

      switch (event.type) {
        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session;
          if (session.payment_status !== 'paid') {
            break;
          }

          const paymentIntentId =
            typeof session.payment_intent === 'string' ? session.payment_intent : undefined;

          const payment = await Payment.findOneAndUpdate(
            {
              stripeSessionId: session.id,
              status: { $ne: 'paid' },
            },
            {
              $set: {
                status: 'paid',
                paidAt: new Date(),
                ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
              },
            },
            { returnDocument: 'after' },
          ).lean();

          const appointmentId =
            payment?.appointmentId?.toString() ?? session.metadata?.appointmentId;

          if (appointmentId && Types.ObjectId.isValid(appointmentId)) {
            await Appointment.updateOne(
              { _id: appointmentId, paymentStatus: { $ne: 'paid' } },
              { $set: { paymentStatus: 'paid' } },
            );
          }
          break;
        }

        case 'checkout.session.expired': {
          const session = event.data.object as Stripe.Checkout.Session;
          await Payment.findOneAndUpdate(
            {
              stripeSessionId: session.id,
              status: 'pending',
            },
            {
              $set: {
                status: 'cancelled',
                failureReason: 'Checkout session expired.',
              },
            },
          );
          break;
        }

        case 'payment_intent.payment_failed': {
          const intent = event.data.object as Stripe.PaymentIntent;
          const failureMessage =
            intent.last_payment_error?.message ?? 'Payment failed during processing.';

          const query: Record<string, unknown> = {
            status: 'pending',
          };

          if (intent.id) {
            const orConds: Record<string, unknown>[] = [{ stripePaymentIntentId: intent.id }];
            if (
              intent.metadata?.appointmentId &&
              Types.ObjectId.isValid(intent.metadata.appointmentId)
            ) {
              orConds.push({ appointmentId: new Types.ObjectId(intent.metadata.appointmentId) });
            }
            query.$or = orConds;
          }

          const updatedPayment = await Payment.findOneAndUpdate(
            query,
            {
              $set: {
                status: 'failed',
                failureReason: failureMessage,
                ...(intent.id ? { stripePaymentIntentId: intent.id } : {}),
              },
            },
            { returnDocument: 'after' },
          ).lean();

          const appointmentId =
            updatedPayment?.appointmentId?.toString() ?? intent.metadata?.appointmentId;

          if (appointmentId && Types.ObjectId.isValid(appointmentId)) {
            await Appointment.updateOne(
              { _id: appointmentId, paymentStatus: { $ne: 'paid' } },
              { $set: { paymentStatus: 'failed' } },
            );
          }
          break;
        }

        default:
          break;
      }

      if (event.id) {
        await WebhookEvent.updateOne(
          { eventId: event.id },
          { $setOnInsert: { eventId: event.id, type: event.type, processedAt: new Date() } },
          { upsert: true },
        );
      }

      res.status(200).json({ received: true });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error instanceof Error ? error.message : 'Webhook processing failed.',
      });
    }
  };
}

export function createPaymentRouter(
  stripeGateway: StripeGateway,
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth);

  // Patient: create Stripe Checkout Session for own eligible appointment
  router.post('/checkout-session', requireRole('patient'), async (req, res, next) => {
    try {
      const parsed = createCheckoutSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid checkout request.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { appointmentId } = parsed.data;
      if (!Types.ObjectId.isValid(appointmentId)) {
        res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
        return;
      }

      const appointment = await Appointment.findById(appointmentId).lean();
      if (!appointment) {
        res.status(404).json({ success: false, message: 'Appointment not found.' });
        return;
      }

      if (appointment.patientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          message: 'You can only pay for your own appointments.',
        });
        return;
      }

      if (!PAYABLE_APPOINTMENT_STATUSES.has(appointment.status)) {
        res.status(400).json({
          success: false,
          message: `Appointments with status "${appointment.status}" are not eligible for payment.`,
        });
        return;
      }

      if (appointment.paymentStatus === 'paid') {
        res.status(409).json({
          success: false,
          message: 'This appointment has already been paid.',
        });
        return;
      }

      const existingPayment = await Payment.findOne({
        appointmentId: appointment._id,
        status: { $in: ['pending', 'paid'] },
      }).lean();

      if (existingPayment) {
        res.status(409).json({
          success: false,
          message:
            existingPayment.status === 'paid'
              ? 'This appointment has already been paid.'
              : 'An active payment checkout session already exists for this appointment.',
        });
        return;
      }

      const amount = Number(appointment.consultationFee);
      if (!Number.isFinite(amount) || amount <= 0) {
        res.status(400).json({
          success: false,
          message: 'Consultation fee must be greater than zero.',
        });
        return;
      }

      const currency = env.STRIPE_CURRENCY;
      const amountMinor = Math.round(amount * 100);

      let sessionResult;
      try {
        sessionResult = await stripeGateway.createCheckoutSession({
          appointmentId: String(appointment._id),
          patientId: req.user!.id,
          patientEmail: req.user!.email,
          doctorName: appointment.doctorName,
          amountMinor,
          currency,
          successUrl: `${env.CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${env.CLIENT_URL}/payment/cancel?appointment_id=${appointment._id}`,
        });
      } catch (err) {
        res.status(400).json({
          success: false,
          message:
            err instanceof Error
              ? err.message
              : 'Unable to initialize Stripe Checkout session.',
        });
        return;
      }

      try {
        const payment = await Payment.create({
          appointmentId: appointment._id,
          patientId: req.user!.id,
          doctorId: appointment.doctorId,
          doctorName: appointment.doctorName,
          stripeSessionId: sessionResult.sessionId,
          stripePaymentIntentId: sessionResult.paymentIntentId,
          amount,
          amountMinor,
          currency,
          status: 'pending',
          metadata: {
            departmentSlug: appointment.departmentSlug,
          },
        });

        res.status(201).json({
          success: true,
          data: {
            paymentId: String(payment._id),
            sessionId: sessionResult.sessionId,
            checkoutUrl: sessionResult.url,
          },
        });
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: number }).code === 11000
        ) {
          res.status(409).json({
            success: false,
            message: 'An active or completed payment already exists for this appointment.',
          });
          return;
        }
        throw err;
      }
    } catch (error) {
      next(error);
    }
  });

  // Patient: payment history
  router.get('/my', requireRole('patient'), async (req, res, next) => {
    try {
      const payments = await Payment.find({ patientId: req.user!.id })
        .sort({ createdAt: -1 })
        .lean();

      res.status(200).json({
        success: true,
        data: payments.map((p) => toSafePayment(p as unknown as Record<string, unknown>)),
      });
    } catch (error) {
      next(error);
    }
  });

  // Patient: verify actual server-side status by Stripe session ID (read-only)
  router.get('/by-session/:sessionId', requireRole('patient'), async (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId);
      const payment = await Payment.findOne({ stripeSessionId: sessionId }).lean();

      if (!payment) {
        res.status(404).json({ success: false, message: 'Payment record not found.' });
        return;
      }

      if (payment.patientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          message: 'You do not have permission to view this payment.',
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: toSafePayment(payment as unknown as Record<string, unknown>),
      });
    } catch (error) {
      next(error);
    }
  });

  // Patient: download PDF invoice for own paid appointment
  router.get(
    '/appointment/:appointmentId/invoice',
    requireRole('patient'),
    async (req, res, next) => {
      try {
        const appointmentId = String(req.params.appointmentId);
        if (!Types.ObjectId.isValid(appointmentId)) {
          res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
          return;
        }

        const appointment = await Appointment.findById(appointmentId).lean();
        if (!appointment) {
          res.status(404).json({ success: false, message: 'Appointment not found.' });
          return;
        }

        if (appointment.patientId !== req.user!.id) {
          res.status(403).json({
            success: false,
            message: 'You can only download invoices for your own appointments.',
          });
          return;
        }

        if (appointment.status === 'cancelled' || appointment.status === 'rejected') {
          res.status(400).json({
            success: false,
            message: `Invoices are not available for ${appointment.status} appointments.`,
          });
          return;
        }

        if (appointment.paymentStatus !== 'paid') {
          res.status(400).json({
            success: false,
            message: 'Invoice is available only after payment is confirmed.',
          });
          return;
        }

        const payment = await Payment.findOne({
          appointmentId: appointment._id,
          status: 'paid',
        });

        if (!payment) {
          res.status(400).json({
            success: false,
            message: 'Confirmed payment record not found for this appointment.',
          });
          return;
        }

        let snapshot = payment.invoiceSnapshot;

        if (!snapshot) {
          const datePart = (payment.paidAt ?? new Date())
            .toISOString()
            .slice(0, 10)
            .replace(/-/g, '');
          const invoiceNumber =
            payment.invoiceNumber ??
            `INV-${datePart}-${String(payment._id).slice(-6).toUpperCase()}`;
          const invoiceGeneratedAt = payment.invoiceGeneratedAt ?? new Date();

          const doctor = await DoctorProfile.findById(appointment.doctorId)
            .select('fullName specialty registrationNumber clinicName location')
            .lean();

          const candidateSnapshot = {
            invoiceNumber,
            invoiceGeneratedAt,
            appointmentId: String(appointment._id),
            patientName: appointment.patientName,
            patientEmail: appointment.patientEmail,
            doctorName: doctor?.fullName ?? appointment.doctorName,
            doctorSpecialty: doctor?.specialty ?? appointment.departmentSlug,
            doctorRegistrationNumber: doctor?.registrationNumber || 'Not provided',
            clinicName: doctor?.clinicName ?? 'MediBridge Partner Clinic',
            clinicLocation: doctor?.location ?? '',
            slotStart: new Date(appointment.slotStart),
            slotEnd: new Date(appointment.slotEnd),
            consultationType: appointment.consultationType,
            consultationFee: payment.amount,
            additionalCharges: 0,
            discount: 0,
            totalAmount: payment.amount,
            currency: payment.currency,
            paymentReference: payment.stripePaymentIntentId ?? payment.stripeSessionId,
            paidAt: new Date(payment.paidAt ?? payment.updatedAt),
          };

          const updatedPayment = await Payment.findOneAndUpdate(
            { _id: payment._id, invoiceSnapshot: { $exists: false } },
            {
              $set: {
                invoiceNumber,
                invoiceGeneratedAt,
                invoiceSnapshot: candidateSnapshot,
              },
            },
            { returnDocument: 'after' },
          ).lean();

          if (updatedPayment?.invoiceSnapshot) {
            snapshot = updatedPayment.invoiceSnapshot;
          } else {
            const refetched = await Payment.findById(payment._id).lean();
            snapshot = refetched?.invoiceSnapshot ?? candidateSnapshot;
          }
        }

        const pdfBuffer = await generateConsultationInvoicePdf({
          invoiceNumber: snapshot.invoiceNumber,
          invoiceGeneratedAt: new Date(snapshot.invoiceGeneratedAt),
          appointmentId: snapshot.appointmentId,
          patientName: snapshot.patientName,
          patientEmail: snapshot.patientEmail,
          doctorName: snapshot.doctorName,
          doctorSpecialty: snapshot.doctorSpecialty,
          doctorRegistrationNumber: snapshot.doctorRegistrationNumber,
          clinicName: snapshot.clinicName,
          clinicLocation: snapshot.clinicLocation,
          slotStart: new Date(snapshot.slotStart),
          slotEnd: new Date(snapshot.slotEnd),
          consultationType: snapshot.consultationType,
          amount: snapshot.totalAmount,
          currency: snapshot.currency,
          paymentReference: snapshot.paymentReference,
          paidAt: new Date(snapshot.paidAt),
        });

        const safeFileName = `medibridge-invoice-${snapshot.invoiceNumber.replace(/[^A-Za-z0-9-_]/g, '')}.pdf`;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(pdfBuffer);
      } catch (error) {
        next(error);
      }
    },
  );

  // Patient owner or Admin: get payment details by ID
  router.get('/:id', requireRole('patient', 'admin'), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid payment ID.' });
        return;
      }

      const payment = await Payment.findById(id).lean();
      if (!payment) {
        res.status(404).json({ success: false, message: 'Payment record not found.' });
        return;
      }

      if (req.user!.role === 'patient' && payment.patientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          message: 'You do not have permission to view this payment.',
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: toSafePayment(payment as unknown as Record<string, unknown>),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createAdminPaymentRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('admin'));

  router.get('/', async (_req, res, next) => {
    try {
      const payments = await Payment.find().sort({ createdAt: -1 }).lean();
      res.status(200).json({
        success: true,
        data: payments.map((p) => toSafePayment(p as unknown as Record<string, unknown>)),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
