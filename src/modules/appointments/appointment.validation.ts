import { z } from 'zod';
import { paginationQuerySchema } from '../../utils/pagination.js';
import {
  APPOINTMENT_STATUSES,
  PAYMENT_STATUSES,
  type AppointmentStatus,
} from './appointment.model.js';

export const createAppointmentSchema = z.object({
  doctorId: z.string().trim().min(1, 'Doctor ID is required.'),
  slotStart: z.string().datetime({ message: 'slotStart must be a valid ISO UTC timestamp.' }),
  consultationType: z.enum(['in-person', 'online']),
  symptoms: z
    .string()
    .trim()
    .min(5, 'Please briefly describe your symptoms or reason for visit.')
    .max(1000),
  contactPhone: z
    .string()
    .trim()
    .max(30, 'Contact phone cannot exceed 30 characters.')
    .optional(),
  medicalHistory: z
    .string()
    .trim()
    .max(1000, 'Medical history cannot exceed 1000 characters.')
    .optional(),
});

export const updateAppointmentStatusSchema = z.object({
  status: z.enum(APPOINTMENT_STATUSES),
});

export const updateConsultationSchema = z.object({
  consultationNotes: z.string().trim().min(3, 'Consultation notes are required.').max(3000),
  prescription: z
    .object({
      medications: z.string().trim().min(2, 'Medications are required.').max(2000),
      instructions: z.string().trim().min(2, 'Instructions are required.').max(2000),
    })
    .optional(),
});

export const ALLOWED_OPERATOR_TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  pending: ['confirmed', 'rejected'],
  confirmed: ['completed', 'cancelled'],
  cancelled: [],
  completed: [],
  rejected: [],
};

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidDateOnly(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function isValidDateQueryValue(value: string): boolean {
  if (DATE_ONLY_PATTERN.test(value)) {
    return isValidDateOnly(value);
  }
  return ISO_DATETIME_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

export function parseDateQueryBoundary(value: string, endOfDay: boolean): Date {
  if (DATE_ONLY_PATTERN.test(value)) {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (endOfDay) {
      parsed.setUTCHours(23, 59, 59, 999);
    }
    return parsed;
  }
  return new Date(value);
}

export const adminAppointmentQuerySchema = paginationQuerySchema
  .extend({
    patient: z.string().trim().max(100).optional(),
    doctor: z.string().trim().max(100).optional(),
    status: z.enum(APPOINTMENT_STATUSES).optional(),
    paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
    from: z
      .string()
      .trim()
      .refine(isValidDateQueryValue, {
        message: 'Date must be YYYY-MM-DD or a valid ISO 8601 timestamp.',
      })
      .optional(),
    to: z
      .string()
      .trim()
      .refine(isValidDateQueryValue, {
        message: 'Date must be YYYY-MM-DD or a valid ISO 8601 timestamp.',
      })
      .optional(),
    sortBy: z.enum(['createdAt', 'slotStart']).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  })
  .strict();
