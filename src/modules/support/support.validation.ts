import { z } from 'zod';

export const createSupportTicketSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Name must be at least 2 characters.')
      .max(100, 'Name must not exceed 100 characters.'),
    email: z
      .string()
      .trim()
      .email('Please enter a valid email address.')
      .max(160, 'Email must not exceed 160 characters.'),
    subject: z
      .string()
      .trim()
      .min(3, 'Subject must be at least 3 characters.')
      .max(200, 'Subject must not exceed 200 characters.'),
    message: z
      .string()
      .trim()
      .min(10, 'Message must be at least 10 characters.')
      .max(3000, 'Message must not exceed 3000 characters.'),
  })
  .strict();
