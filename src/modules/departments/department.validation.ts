import { z } from 'zod';
import { booleanQuerySchema, paginationQuerySchema } from '../../utils/pagination.js';

const iconEnum = z.enum(['heart', 'brain', 'baby', 'sparkles', 'bone', 'stethoscope']);

export const createDepartmentSchema = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9-]+$/, 'Slug must contain lowercase letters, numbers, and hyphens only.')
    .optional(),
  description: z.string().trim().min(10).max(500),
  iconName: iconEnum.default('stethoscope'),
  commonConditions: z.array(z.string().trim().min(1)).max(10).default([]),
  isActive: z.boolean().default(true),
});

export const updateDepartmentSchema = createDepartmentSchema.partial();

export const adminDepartmentQuerySchema = paginationQuerySchema
  .extend({
    search: z.string().trim().max(100).optional(),
    isActive: booleanQuerySchema.optional(),
  })
  .strict();
