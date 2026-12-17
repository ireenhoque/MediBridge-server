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
});

export const updateAppointmentStatusSchema = z.object({
  status: z.enum(APPOINTMENT_STATUSES),
});

export const ALLOWED_OPERATOR_TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  pending: ['confirmed', 'rejected'],
  confirmed: ['completed', 'cancelled'],
  cancelled: [],
  completed: [],
  rejected: [],
};
