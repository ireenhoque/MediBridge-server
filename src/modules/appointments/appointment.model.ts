import mongoose, { Schema, type Document, type Types } from 'mongoose';

export const APPOINTMENT_STATUSES = [
  'pending',
  'confirmed',
  'cancelled',
  'completed',
  'rejected',
] as const;

export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

export const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface IPrescription {
  medications: string;
  instructions: string;
  issuedAt: Date;
}

export interface IAppointment extends Document {
  patientId: string;
  patientName: string;
  patientEmail: string;
  doctorId: Types.ObjectId;
  doctorUserId: string;
  doctorName: string;
  departmentSlug: string;
  slotStart: Date;
  slotEnd: Date;
  consultationType: 'in-person' | 'online';
  consultationFee: number;
  symptoms: string;
  contactPhone?: string;
  medicalHistory?: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  consultationNotes?: string;
  prescription?: IPrescription;
  createdAt: Date;
  updatedAt: Date;
}

const appointmentSchema = new Schema<IAppointment>(
  {
    patientId: { type: String, required: true, index: true },
    patientName: { type: String, required: true, trim: true },
    patientEmail: { type: String, required: true, trim: true },
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: 'DoctorProfile',
      required: true,
      index: true,
    },
    doctorUserId: { type: String, required: true, index: true },
    doctorName: { type: String, required: true, trim: true },
    departmentSlug: { type: String, required: true, trim: true },
    slotStart: { type: Date, required: true, index: true },
    slotEnd: { type: Date, required: true },
    consultationType: {
      type: String,
      enum: ['in-person', 'online'],
      required: true,
    },
    consultationFee: { type: Number, required: true, min: 0 },
    symptoms: { type: String, required: true, trim: true, maxlength: 1000 },
    contactPhone: { type: String, trim: true, maxlength: 30 },
    medicalHistory: { type: String, trim: true, maxlength: 1000 },
    status: {
      type: String,
      enum: APPOINTMENT_STATUSES,
      default: 'pending',
      required: true,
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUSES,
      default: 'pending',
      required: true,
    },
    consultationNotes: { type: String, trim: true, maxlength: 3000 },
    prescription: {
      type: {
        medications: { type: String, required: true, trim: true, maxlength: 2000 },
        instructions: { type: String, required: true, trim: true, maxlength: 2000 },
        issuedAt: { type: Date, required: true },
      },
      _id: false,
      required: false,
    },
  },
  { timestamps: true },
);

// Database-level safeguard against double booking active slots (Challenge 2)
appointmentSchema.index(
  { doctorId: 1, slotStart: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ['pending', 'confirmed'] },
    },
  },
);

// Admin listing patterns: newest-first default, plus status/payment filters over appointment dates.
appointmentSchema.index({ createdAt: -1, _id: -1 });
appointmentSchema.index({ status: 1, slotStart: 1, _id: 1 });
appointmentSchema.index({ paymentStatus: 1, slotStart: 1, _id: 1 });

export const Appointment =
  mongoose.models.Appointment ||
  mongoose.model<IAppointment>('Appointment', appointmentSchema);
