import { z } from 'zod';

export const createReviewSchema = z.object({
  appointmentId: z.string().trim().min(1, 'Appointment ID is required.'),
  rating: z
    .number()
    .int('Rating must be a whole number.')
    .min(1, 'Rating must be between 1 and 5.')
    .max(5, 'Rating must be between 1 and 5.'),
  comment: z
    .string()
    .trim()
    .min(5, 'Review comment must be at least 5 characters.')
    .max(1000, 'Review comment cannot exceed 1000 characters.'),
});

export const doctorReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(20).default(5),
});
