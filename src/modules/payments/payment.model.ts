import mongoose, { Schema, type Document, type Types } from 'mongoose';

export const PAYMENT_RECORD_STATUSES = ['pending', 'paid', 'failed', 'cancelled'] as const;
export type PaymentRecordStatus = (typeof PAYMENT_RECORD_STATUSES)[number];

export interface IInvoiceSnapshot {
  invoiceNumber: string;
  invoiceGeneratedAt: Date;
  appointmentId: string;
  patientName: string;
  patientEmail: string;
  doctorName: string;
  doctorSpecialty: string;
  doctorRegistrationNumber: string;
  clinicName: string;
  clinicLocation: string;
  slotStart: Date;
  slotEnd: Date;
  consultationType: string;
  consultationFee: number;
  additionalCharges: number;
  discount: number;
  totalAmount: number;
  currency: string;
  paymentReference: string;
  paidAt: Date;
}

export interface IPayment extends Document {
  appointmentId: Types.ObjectId;
  patientId: string;
  doctorId: Types.ObjectId;
  doctorName: string;
  stripeSessionId: string;
  stripePaymentIntentId?: string;
  amount: number;
  amountMinor: number;
  currency: string;
  status: PaymentRecordStatus;
  paidAt?: Date;
  invoiceNumber?: string;
  invoiceGeneratedAt?: Date;
  invoiceSnapshot?: IInvoiceSnapshot;
  failureReason?: string;
  requiresReconciliation?: boolean;
  reconciliationReason?: string;
  metadata?: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<IPayment>(
  {
    appointmentId: {
      type: Schema.Types.ObjectId,
      ref: 'Appointment',
      required: true,
    },
    patientId: { type: String, required: true, index: true },
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: 'DoctorProfile',
      required: true,
    },
    doctorName: { type: String, required: true, trim: true },
    stripeSessionId: { type: String, required: true, unique: true, index: true },
    stripePaymentIntentId: { type: String, sparse: true, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    amountMinor: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, lowercase: true, trim: true },
    status: {
      type: String,
      enum: PAYMENT_RECORD_STATUSES,
      default: 'pending',
      required: true,
      index: true,
    },
    paidAt: { type: Date },
    invoiceNumber: { type: String, unique: true, sparse: true, trim: true },
    invoiceGeneratedAt: { type: Date },
    invoiceSnapshot: {
      type: {
        invoiceNumber: { type: String, required: true },
        invoiceGeneratedAt: { type: Date, required: true },
        appointmentId: { type: String, required: true },
        patientName: { type: String, required: true },
        patientEmail: { type: String, required: true },
        doctorName: { type: String, required: true },
        doctorSpecialty: { type: String, required: true },
        doctorRegistrationNumber: { type: String, required: true },
        clinicName: { type: String, required: true },
        clinicLocation: { type: String, default: '' },
        slotStart: { type: Date, required: true },
        slotEnd: { type: Date, required: true },
        consultationType: { type: String, required: true },
        consultationFee: { type: Number, required: true },
        additionalCharges: { type: Number, required: true },
        discount: { type: Number, required: true },
        totalAmount: { type: Number, required: true },
        currency: { type: String, required: true },
        paymentReference: { type: String, required: true },
        paidAt: { type: Date, required: true },
      },
      _id: false,
      required: false,
    },
    failureReason: { type: String, trim: true },
    requiresReconciliation: { type: Boolean, default: false },
    reconciliationReason: { type: String, trim: true },
    metadata: { type: Map, of: String },
  },
  { timestamps: true },
);

// Prevent duplicate active or paid payments for the same appointment
paymentSchema.index(
  { appointmentId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['pending', 'paid'] },
    },
  },
);

export const Payment =
  mongoose.models.Payment || mongoose.model<IPayment>('Payment', paymentSchema);

export interface IWebhookEvent extends Document {
  eventId: string;
  type: string;
  processedAt: Date;
}

const webhookEventSchema = new Schema<IWebhookEvent>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    type: { type: String, required: true },
    processedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);

export const WebhookEvent =
  mongoose.models.WebhookEvent ||
  mongoose.model<IWebhookEvent>('WebhookEvent', webhookEventSchema);
