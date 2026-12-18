import { z } from 'zod';
import { APPOINTMENT_STATUSES, type AppointmentStatus } from './appointment.model.js';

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
