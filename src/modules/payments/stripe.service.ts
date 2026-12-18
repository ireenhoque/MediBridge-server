import Stripe from 'stripe';
import { env, isStripeConfigured } from '../../config/env.js';

export interface CreateCheckoutInput {
  appointmentId: string;
  patientId: string;
  patientEmail: string;
  doctorName: string;
  amountMinor: number;
  currency: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey?: string;
}

export interface CheckoutSessionResult {
  sessionId: string;
  url: string;
  paymentIntentId?: string;
}

export interface CheckoutSessionState {
  id: string;
  status: string;
  paymentStatus: string;
  expiresAt?: number;
}

export interface StripeGateway {
  createCheckoutSession(input: CreateCheckoutInput): Promise<CheckoutSessionResult>;
  retrieveCheckoutSession?(sessionId: string): Promise<CheckoutSessionState>;
  expireCheckoutSession?(sessionId: string): Promise<CheckoutSessionState>;
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event;
}

function toCheckoutSessionState(session: Stripe.Checkout.Session): CheckoutSessionState {
  return {
    id: session.id,
    status: session.status ?? 'unknown',
    paymentStatus: session.payment_status,
    ...(typeof session.expires_at === 'number' ? { expiresAt: session.expires_at } : {}),
  };
}

export function createStripeGateway(): StripeGateway {
  let client: Stripe | null = null;

  const getClient = (): Stripe => {
    if (!isStripeConfigured || !env.STRIPE_SECRET_KEY) {
      throw new Error('Stripe is not configured. Set STRIPE_SECRET_KEY in server/.env.');
    }
    if (!client) {
      client = new Stripe(env.STRIPE_SECRET_KEY);
    }
    return client;
  };

  return {
    async createCheckoutSession(input) {
      const stripe = getClient();
      const params: Stripe.Checkout.SessionCreateParams = {
        mode: 'payment',
        customer_email: input.patientEmail,
        line_items: [
          {
            price_data: {
              currency: input.currency,
              unit_amount: input.amountMinor,
              product_data: {
                name: `Consultation with ${input.doctorName}`,
                description: `MediBridge Appointment #${input.appointmentId}`,
              },
            },
            quantity: 1,
          },
        ],
        metadata: {
          appointmentId: input.appointmentId,
          patientId: input.patientId,
        },
        payment_intent_data: {
          metadata: {
            appointmentId: input.appointmentId,
            patientId: input.patientId,
          },
        },
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
      };

      const session = input.idempotencyKey
        ? await stripe.checkout.sessions.create(params, {
            idempotencyKey: input.idempotencyKey,
          })
        : await stripe.checkout.sessions.create(params);

      if (!session.url) {
        throw new Error('Stripe did not return a checkout URL.');
      }

      return {
        sessionId: session.id,
        url: session.url,
        paymentIntentId:
          typeof session.payment_intent === 'string' ? session.payment_intent : undefined,
      };
    },

    async retrieveCheckoutSession(sessionId) {
      const stripe = getClient();
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      return toCheckoutSessionState(session);
    },

    async expireCheckoutSession(sessionId) {
      const stripe = getClient();
      const session = await stripe.checkout.sessions.expire(sessionId);
      return toCheckoutSessionState(session);
    },

    constructWebhookEvent(rawBody, signature) {
      const stripe = getClient();
      if (!env.STRIPE_WEBHOOK_SECRET) {
        throw new Error('STRIPE_WEBHOOK_SECRET is not configured.');
      }
      return stripe.webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET);
    },
  };
}
