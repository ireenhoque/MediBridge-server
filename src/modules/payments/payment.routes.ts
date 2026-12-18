import { Router, type Request, type RequestHandler, type Response } from 'express';
import { Types } from 'mongoose';
import type Stripe from 'stripe';
import { env, isPaymentsEnabled } from '../../config/env.js';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { generateConsultationInvoicePdf } from './invoice.service.js';
import { Payment, WebhookEvent } from './payment.model.js';
import {
  PAYABLE_APPOINTMENT_STATUSES,
  RESERVATION_SESSION_PREFIX,
  isDuplicateKeyError,
  isReservationSessionId,
} from './payment.service.js';
import { createCheckoutSessionSchema } from './payment.validation.js';
import type { StripeGateway } from './stripe.service.js';

const CHECKOUT_RESERVATION_TTL_MS = 5 * 60 * 1000;

type RetryInspection =
  | { kind: 'allow' }
  | { kind: 'conflict'; message: string };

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
    requiresReconciliation: Boolean(p.requiresReconciliation),
    reconciliationReason: p.reconciliationReason ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

function isStripeResourceMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: string; statusCode?: number };
  return candidate.code === 'resource_missing' || candidate.statusCode === 404;
}

async function cancelExpiredPendingPayment(
  paymentId: Types.ObjectId,
): Promise<'cancelled' | 'paid' | 'active'> {
  const cancelled = await Payment.findOneAndUpdate(
    { _id: paymentId, status: 'pending' },
    {
      $set: {
        status: 'cancelled',
        failureReason: 'Checkout session expired.',
      },
    },
    { returnDocument: 'after' },
  ).lean();

  if (!cancelled) {
    const latest = await Payment.findById(paymentId).lean();
    if (latest?.status === 'paid') return 'paid';
    if (latest?.status === 'pending') return 'active';
    return 'cancelled';
  }

  await Appointment.updateOne(
    {
      _id: cancelled.appointmentId,
      status: { $in: ['pending', 'confirmed'] },
      paymentStatus: { $ne: 'paid' },
    },
    { $set: { paymentStatus: 'failed' } },
  );

  return 'cancelled';
}

async function inspectPendingPaymentForRetry(
  payment: {
    _id: Types.ObjectId;
    stripeSessionId: string;
    createdAt?: Date;
  },
  stripeGateway: StripeGateway,
): Promise<RetryInspection> {
  if (isReservationSessionId(payment.stripeSessionId)) {
    const createdAt = payment.createdAt ? new Date(payment.createdAt).getTime() : 0;
    if (Date.now() - createdAt < CHECKOUT_RESERVATION_TTL_MS) {
      return {
        kind: 'conflict',
        message: 'A checkout session is already being prepared for this appointment.',
      };
    }

    const failedReservation = await Payment.findOneAndUpdate(
      { _id: payment._id, status: 'pending' },
      {
        $set: {
          status: 'failed',
          failureReason: 'Checkout session initialization was interrupted.',
        },
      },
      { returnDocument: 'after' },
    ).lean();

    if (failedReservation) return { kind: 'allow' };
    const latest = await Payment.findById(payment._id).lean();
    if (latest?.status === 'paid') {
      return { kind: 'conflict', message: 'This appointment has already been paid.' };
    }
    if (latest?.status === 'pending') {
      return {
        kind: 'conflict',
        message: 'A checkout session is already being prepared for this appointment.',
      };
    }
    return { kind: 'allow' };
  }

  if (!stripeGateway.retrieveCheckoutSession) {
    return {
      kind: 'conflict',
      message: 'An active payment checkout session already exists for this appointment.',
    };
  }

  let session;
  try {
    session = await stripeGateway.retrieveCheckoutSession(payment.stripeSessionId);
  } catch (error) {
    if (isStripeResourceMissingError(error)) {
      const outcome = await cancelExpiredPendingPayment(payment._id);
      if (outcome === 'paid') {
        return { kind: 'conflict', message: 'This appointment has already been paid.' };
      }
      if (outcome === 'active') {
        return {
          kind: 'conflict',
          message: 'A checkout session is already being prepared for this appointment.',
        };
      }
      return { kind: 'allow' };
    }
    return {
      kind: 'conflict',
      message: 'Unable to verify the existing checkout session. Please try again.',
    };
  }

  if (session.status === 'expired') {
    const outcome = await cancelExpiredPendingPayment(payment._id);
    if (outcome === 'paid') {
      return { kind: 'conflict', message: 'This appointment has already been paid.' };
    }
    if (outcome === 'active') {
      return {
        kind: 'conflict',
        message: 'A checkout session is already being prepared for this appointment.',
      };
    }
    return { kind: 'allow' };
  }

  if (session.status === 'complete') {
    return {
      kind: 'conflict',
      message:
        session.paymentStatus === 'paid'
          ? 'Payment for this appointment has already completed and is awaiting confirmation.'
          : 'The existing checkout session has completed and is awaiting payment confirmation.',
    };
  }

  return {
    kind: 'conflict',
    message: 'An active payment checkout session already exists for this appointment.',
  };
}

async function inspectPreviousPaymentForRetry(
  payment: {
    stripeSessionId: string;
  },
  stripeGateway: StripeGateway,
): Promise<RetryInspection> {
  if (!stripeGateway.retrieveCheckoutSession || isReservationSessionId(payment.stripeSessionId)) {
    return { kind: 'allow' };
  }

  let session;
  try {
    session = await stripeGateway.retrieveCheckoutSession(payment.stripeSessionId);
  } catch (error) {
    if (isStripeResourceMissingError(error)) return { kind: 'allow' };
    return {
      kind: 'conflict',
      message: 'Unable to verify the previous checkout session. Please try again.',
    };
  }

  if (session.status === 'expired') return { kind: 'allow' };
  if (session.status === 'complete') {
    return {
      kind: 'conflict',
      message:
        session.paymentStatus === 'paid'
          ? 'Payment for this appointment has already completed and is awaiting confirmation.'
          : 'A previous checkout session is still being processed.',
    };
  }
  return {
    kind: 'conflict',
    message: 'A previous payment checkout session is still active for this appointment.',
  };
}

async function markPaymentPaid(
  sessionId: string,
  paymentIntentId: string | undefined,
  stripeGateway: StripeGateway,
) {
  const paidUpdate = {
    $set: {
      status: 'paid',
      paidAt: new Date(),
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    },
    $unset: { failureReason: 1 },
  };

  try {
    return await Payment.findOneAndUpdate(
      {
        stripeSessionId: sessionId,
        status: { $ne: 'paid' },
      },
      paidUpdate,
      { returnDocument: 'after' },
    ).lean();
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;

    const target = await Payment.findOne({ stripeSessionId: sessionId }).lean();
    if (!target) return null;

    const pendingConflicts = await Payment.find({
      appointmentId: target.appointmentId,
      _id: { $ne: target._id },
      status: 'pending',
    })
      .select('_id stripeSessionId')
      .lean();

    if (pendingConflicts.length === 0) {
      const paidConflict = await Payment.findOne({
        appointmentId: target.appointmentId,
        _id: { $ne: target._id },
        status: 'paid',
      }).lean();
      if (paidConflict) {
        if (target.status !== 'paid') {
          await Payment.updateOne(
            { _id: target._id, status: { $ne: 'paid' } },
            {
              $set: {
                status: 'cancelled',
                failureReason: 'Duplicate Stripe payment requires manual reconciliation.',
                requiresReconciliation: true,
                reconciliationReason:
                  'A second successful Stripe payment was received for an appointment with an existing confirmed payment. Manual review and a possible refund are required; no automatic refund was issued.',
              },
            },
          );
        }
        return null;
      }
      throw error;
    }

    for (const conflict of pendingConflicts) {
      const cancelled = await Payment.findOneAndUpdate(
        { _id: conflict._id, status: 'pending' },
        {
          $set: {
            status: 'cancelled',
            failureReason: 'Superseded by a completed payment session.',
          },
        },
        { returnDocument: 'after' },
      ).lean();

      if (
        cancelled &&
        !isReservationSessionId(conflict.stripeSessionId) &&
        stripeGateway.expireCheckoutSession
      ) {
        try {
          await stripeGateway.expireCheckoutSession(conflict.stripeSessionId);
        } catch {
          // The superseded session may already have completed; reconciliation
          // logic handles a later duplicate-payment webhook safely.
        }
      }
    }

    return await Payment.findOneAndUpdate(
      {
        stripeSessionId: sessionId,
        status: { $ne: 'paid' },
      },
      paidUpdate,
      { returnDocument: 'after' },
    ).lean();
  }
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

    let claimedEventId: string | null = null;
    try {
      if (event.id) {
        try {
          await WebhookEvent.create({
            eventId: event.id,
            type: event.type,
            processedAt: new Date(),
          });
          claimedEventId = event.id;
        } catch (error) {
          if (isDuplicateKeyError(error)) {
            res.status(200).json({ received: true, duplicate: true });
            return;
          }
          throw error;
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

          const updatedPayment = await markPaymentPaid(
            session.id,
            paymentIntentId,
            stripeGateway,
          );
          const payment =
            updatedPayment ?? (await Payment.findOne({ stripeSessionId: session.id }).lean());

          if (!payment) {
            break;
          }

          const appointmentId = payment.appointmentId?.toString();
          if (!appointmentId || !Types.ObjectId.isValid(appointmentId)) {
            break;
          }

          const appointment = await Appointment.findById(appointmentId).lean();
          if (!appointment) {
            if (updatedPayment) {
              await Payment.updateOne(
                { _id: payment._id, status: 'paid' },
                {
                  $set: {
                    requiresReconciliation: true,
                    reconciliationReason:
                      'Payment succeeded but the associated appointment was not found. Manual review is required.',
                  },
                },
              );
            }
            break;
          }

          if (appointment.status === 'cancelled' || appointment.status === 'rejected') {
            const paidAtMs = payment.paidAt ? new Date(payment.paidAt).getTime() : null;
            const appointmentUpdatedMs = appointment.updatedAt
              ? new Date(appointment.updatedAt).getTime()
              : null;
            const succeededAfterInvalidation =
              Boolean(updatedPayment) ||
              (paidAtMs !== null &&
                appointmentUpdatedMs !== null &&
                paidAtMs > appointmentUpdatedMs);

            if (succeededAfterInvalidation) {
              await Payment.updateOne(
                { _id: payment._id, status: 'paid' },
                {
                  $set: {
                    requiresReconciliation: true,
                    reconciliationReason: `Payment succeeded after the appointment was ${appointment.status}. No automatic refund was issued; manual reconciliation is required.`,
                  },
                },
              );
            }
            break;
          }

          if (appointment.paymentStatus !== 'paid') {
            await Appointment.updateOne(
              {
                _id: appointment._id,
                status: { $in: ['pending', 'confirmed', 'completed'] },
                paymentStatus: { $ne: 'paid' },
              },
              { $set: { paymentStatus: 'paid' } },
            );
          }
          break;
        }

        case 'checkout.session.expired': {
          const session = event.data.object as Stripe.Checkout.Session;
          const updatedPayment = await Payment.findOneAndUpdate(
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
            { returnDocument: 'after' },
          ).lean();

          if (updatedPayment) {
            await Appointment.updateOne(
              {
                _id: updatedPayment.appointmentId,
                status: { $in: ['pending', 'confirmed'] },
                paymentStatus: { $ne: 'paid' },
              },
              { $set: { paymentStatus: 'failed' } },
            );
          }
          break;
        }

        case 'payment_intent.payment_failed': {
          const intent = event.data.object as Stripe.PaymentIntent;
          const failureMessage =
            intent.last_payment_error?.message ?? 'Payment failed during processing.';

          const orConds: Record<string, unknown>[] = [];
          if (intent.id) {
            orConds.push({ stripePaymentIntentId: intent.id });
          }
          if (
            intent.metadata?.appointmentId &&
            Types.ObjectId.isValid(intent.metadata.appointmentId)
          ) {
            orConds.push({
              appointmentId: new Types.ObjectId(intent.metadata.appointmentId),
              stripePaymentIntentId: null,
            });
          }
          if (orConds.length === 0) {
            break;
          }

          const updatedPayment = await Payment.findOneAndUpdate(
            {
              status: 'pending',
              $or: orConds,
            },
            {
              $set: {
                status: 'failed',
                failureReason: failureMessage,
                ...(intent.id ? { stripePaymentIntentId: intent.id } : {}),
              },
            },
            { returnDocument: 'after' },
          ).lean();

          if (updatedPayment) {
            await Appointment.updateOne(
              {
                _id: updatedPayment.appointmentId,
                status: { $in: ['pending', 'confirmed'] },
                paymentStatus: { $ne: 'paid' },
              },
              { $set: { paymentStatus: 'failed' } },
            );
          }
          break;
        }

        default:
          break;
      }

      res.status(200).json({ received: true });
    } catch (error) {
      if (claimedEventId) {
        await WebhookEvent.deleteOne({ eventId: claimedEventId }).catch(() => undefined);
      }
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
      if (!isPaymentsEnabled) {
        res.status(503).json({ success: false, message: 'Payments are currently disabled.' });
        return;
      }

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

      const paidPayment = await Payment.findOne({
        appointmentId: appointment._id,
        status: 'paid',
      }).lean();
      if (paidPayment) {
        res.status(409).json({
          success: false,
          message: 'This appointment has already been paid.',
        });
        return;
      }

      const pendingPayment = await Payment.findOne({
        appointmentId: appointment._id,
        status: 'pending',
      })
        .sort({ createdAt: -1 })
        .lean();

      if (pendingPayment) {
        const inspection = await inspectPendingPaymentForRetry(pendingPayment, stripeGateway);
        if (inspection.kind === 'conflict') {
          res.status(409).json({ success: false, message: inspection.message });
          return;
        }
      } else {
        const previousPayment = await Payment.findOne({
          appointmentId: appointment._id,
          status: { $in: ['failed', 'cancelled'] },
        })
          .sort({ createdAt: -1 })
          .lean();

        if (previousPayment) {
          const inspection = await inspectPreviousPaymentForRetry(previousPayment, stripeGateway);
          if (inspection.kind === 'conflict') {
            res.status(409).json({ success: false, message: inspection.message });
            return;
          }
        }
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

      const reservationId = new Types.ObjectId();
      const reservationSessionId = `${RESERVATION_SESSION_PREFIX}${reservationId.toString()}`;

      let reservation;
      try {
        reservation = await Payment.create({
          _id: reservationId,
          appointmentId: appointment._id,
          patientId: req.user!.id,
          doctorId: appointment.doctorId,
          doctorName: appointment.doctorName,
          stripeSessionId: reservationSessionId,
          amount,
          amountMinor,
          currency,
          status: 'pending',
          metadata: {
            departmentSlug: appointment.departmentSlug,
          },
        });
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          res.status(409).json({
            success: false,
            message: 'An active or completed payment already exists for this appointment.',
          });
          return;
        }
        throw err;
      }

      const eligibleAppointment = await Appointment.findById(appointment._id)
        .select('patientId status paymentStatus')
        .lean();

      if (
        !eligibleAppointment ||
        eligibleAppointment.patientId !== req.user!.id ||
        !PAYABLE_APPOINTMENT_STATUSES.has(eligibleAppointment.status) ||
        eligibleAppointment.paymentStatus === 'paid'
      ) {
        await Payment.updateOne(
          { _id: reservation._id, status: 'pending' },
          {
            $set: {
              status: 'cancelled',
              failureReason: 'Appointment is no longer eligible for payment.',
            },
          },
        );

        if (
          eligibleAppointment &&
          eligibleAppointment.patientId === req.user!.id &&
          eligibleAppointment.paymentStatus === 'paid'
        ) {
          res.status(409).json({
            success: false,
            message: 'This appointment has already been paid.',
          });
          return;
        }

        res.status(400).json({
          success: false,
          message: eligibleAppointment
            ? `Appointments with status "${eligibleAppointment.status}" are not eligible for payment.`
            : 'Appointment not found.',
        });
        return;
      }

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
          idempotencyKey: `checkout-session-${String(reservation._id)}`,
        });
      } catch (err) {
        await Payment.updateOne(
          {
            _id: reservation._id,
            status: 'pending',
            stripeSessionId: reservationSessionId,
          },
          {
            $set: {
              status: 'failed',
              failureReason: 'Unable to initialize Stripe Checkout session.',
            },
          },
        );
        res.status(400).json({
          success: false,
          message:
            err instanceof Error
              ? err.message
              : 'Unable to initialize Stripe Checkout session.',
        });
        return;
      }

      const payment = await Payment.findOneAndUpdate(
        {
          _id: reservation._id,
          status: 'pending',
          stripeSessionId: reservationSessionId,
        },
        {
          $set: {
            stripeSessionId: sessionResult.sessionId,
            ...(sessionResult.paymentIntentId
              ? { stripePaymentIntentId: sessionResult.paymentIntentId }
              : {}),
          },
        },
        { returnDocument: 'after' },
      ).lean();

      if (!payment) {
        if (stripeGateway.expireCheckoutSession) {
          try {
            await stripeGateway.expireCheckoutSession(sessionResult.sessionId);
          } catch {
            // Best-effort cleanup only; the appointment is no longer eligible.
          }
        }
        res.status(409).json({
          success: false,
          message: 'Payment initialization was cancelled because the appointment is no longer eligible.',
        });
        return;
      }

      await Appointment.updateOne(
        {
          _id: appointment._id,
          status: { $in: ['pending', 'confirmed'] },
          paymentStatus: { $ne: 'paid' },
        },
        { $set: { paymentStatus: 'pending' } },
      );

      res.status(201).json({
        success: true,
        data: {
          paymentId: String(payment._id),
          sessionId: sessionResult.sessionId,
          checkoutUrl: sessionResult.url,
        },
      });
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
