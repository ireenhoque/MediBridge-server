import { z } from 'zod';

export const createCheckoutSessionSchema = z.object({
  appointmentId: z.string().trim().min(1, 'Appointment ID is required.'),
});
