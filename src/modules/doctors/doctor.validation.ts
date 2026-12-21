import { z } from 'zod';
import { booleanQuerySchema, paginationQuerySchema } from '../../utils/pagination.js';

export const upsertDoctorProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  profileImage: z.string().url().optional().or(z.literal('')),
  departmentSlug: z.string().trim().min(2).max(80),
  specialty: z.string().trim().min(2).max(100),
  qualifications: z.string().trim().min(2).max(200),
  experienceYears: z.coerce.number().int().min(0).max(70),
  registrationNumber: z.string().trim().min(3).max(60),
  consultationFee: z.coerce.number().min(0).max(10000),
  location: z.string().trim().min(2).max(100),
  clinicName: z.string().trim().min(2).max(150),
  bio: z.string().trim().min(10).max(1500),
  languages: z.array(z.string().trim().min(1)).min(1).max(10).default(['English']),
  consultationType: z.enum(['in-person', 'online', 'both']).default('both'),
  isActive: z.boolean().default(true),
});

export const verifyDoctorSchema = z.object({
  verificationStatus: z.enum(['pending', 'verified', 'rejected']),
});

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const doctorQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  department: z.string().trim().max(80).optional(),
  location: z.string().trim().max(100).optional(),
  minFee: z.preprocess(emptyToUndefined, z.coerce.number().min(0).optional()),
  maxFee: z.preprocess(emptyToUndefined, z.coerce.number().min(0).optional()),
  sort: z.preprocess(
    emptyToUndefined,
    z.enum(['newest', 'fee-asc', 'fee-desc', 'exp-desc', 'rating-desc']).default('newest'),
  ),
  page: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(1)),
  limit: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(50).default(9)),
});

export const adminDoctorQuerySchema = paginationQuerySchema
  .extend({
    search: z.string().trim().max(100).optional(),
    specialty: z.string().trim().max(100).optional(),
    department: z.string().trim().max(80).optional(),
    verificationStatus: z.enum(['pending', 'verified', 'rejected']).optional(),
    consultationType: z.enum(['in-person', 'online', 'both']).optional(),
    isActive: booleanQuerySchema.optional(),
  })
  .strict();
