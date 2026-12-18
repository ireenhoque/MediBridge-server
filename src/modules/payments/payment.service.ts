import { Types } from 'mongoose';
import type { AppointmentStatus } from '../appointments/appointment.model.js';
import { Payment } from './payment.model.js';
import type { StripeGateway } from './stripe.service.js';

export const PAYABLE_APPOINTMENT_STATUSES = new Set<AppointmentStatus>(['pending', 'confirmed']);
export const RESERVATION_SESSION_PREFIX = 'reservation_';

export function isReservationSessionId(sessionId: string): boolean {
  return sessionId.startsWith(RESERVATION_SESSION_PREFIX);
}

export function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: number }).code === 11000,
  );
}

/**
 * Cancels any unpaid pending payments for an appointment and best-effort expires
 * their active Stripe Checkout Sessions. Paid payments are never modified.
 */
export async function cancelPendingPaymentsForAppointment(
  appointmentId: Types.ObjectId | string,
  reason: string,
  stripeGateway?: StripeGateway,
): Promise<void> {
  const pendingPayments = await Payment.find({
    appointmentId,
    status: 'pending',
  })
    .select('_id stripeSessionId')
    .lean();

  for (const pending of pendingPayments) {
    const cancelled = await Payment.findOneAndUpdate(
      { _id: pending._id, status: 'pending' },
      { $set: { status: 'cancelled', failureReason: reason } },
      { returnDocument: 'after' },
    ).lean();

    if (
      cancelled &&
      !isReservationSessionId(cancelled.stripeSessionId) &&
      stripeGateway?.expireCheckoutSession
    ) {
      try {
        await stripeGateway.expireCheckoutSession(cancelled.stripeSessionId);
      } catch {
        // The session may already be complete or expired. The local payment is
        // cancelled; a later completed webhook is handled as paid-after-cancel
        // reconciliation instead of reactivating the appointment.
      }
    }
  }
}
