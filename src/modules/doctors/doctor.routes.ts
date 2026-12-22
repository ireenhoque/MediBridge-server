import { Router, type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { Types } from 'mongoose';
import {
  buildPaginationMetadata,
  escapeRegex,
} from '../../utils/pagination.js';
import { Department } from '../departments/department.model.js';
import { DoctorProfile } from './doctor.model.js';
import {
  adminDoctorQuerySchema,
  doctorQuerySchema,
  upsertDoctorProfileSchema,
  verifyDoctorSchema,
} from './doctor.validation.js';

const PUBLIC_DOCTOR_PROJECTION = {
  userId: 0,
  __v: 0,
} as const;

export function createDoctorRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();

  // Public specialist search & pagination (Challenge 4)
  router.get('/', async (req, res, next) => {
    try {
      const parsed = doctorQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid search query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { search, department, location, minFee, maxFee, sort, page, limit } = parsed.data;

      if (minFee !== undefined && maxFee !== undefined && minFee > maxFee) {
        res.status(400).json({
          success: false,
          message: 'minFee cannot be greater than maxFee.',
        });
        return;
      }

      const filter: Record<string, unknown> = {
        verificationStatus: 'verified',
        isActive: true,
        isAccountSuspended: { $ne: true },
      };

      if (department && department !== 'all') {
        filter.departmentSlug = department.toLowerCase();
      }

      if (location && location !== 'all') {
        filter.location = { $regex: escapeRegex(location), $options: 'i' };
      }

      if (minFee !== undefined || maxFee !== undefined) {
        const feeFilter: Record<string, number> = {};
        if (minFee !== undefined) feeFilter.$gte = minFee;
        if (maxFee !== undefined) feeFilter.$lte = maxFee;
        filter.consultationFee = feeFilter;
      }

      if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        filter.$or = [{ fullName: regex }, { specialty: regex }];
      }

      const sortMap: Record<string, Record<string, 1 | -1>> = {
        newest: { createdAt: -1 },
        'fee-asc': { consultationFee: 1, createdAt: -1 },
        'fee-desc': { consultationFee: -1, createdAt: -1 },
        'exp-desc': { experienceYears: -1, createdAt: -1 },
        'rating-desc': { averageRating: -1, reviewCount: -1 },
      };

      const skip = (page - 1) * limit;

      const [items, total] = await Promise.all([
        DoctorProfile.find(filter, PUBLIC_DOCTOR_PROJECTION)
          .sort(sortMap[sort] ?? sortMap.newest)
          .skip(skip)
          .limit(limit)
          .lean(),
        DoctorProfile.countDocuments(filter),
      ]);

      res.status(200).json({
        success: true,
        data: {
          items,
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Authenticated operator: get own doctor profile (must precede /:id)
  router.get('/me', requireAuth, requireRole('operator'), async (req, res, next) => {
    try {
      const profile = await DoctorProfile.findOne({ userId: req.user!.id }).lean();
      if (!profile) {
        res.status(404).json({
          success: false,
          message: 'Doctor profile not found. Please complete your profile.',
        });
        return;
      }
      res.status(200).json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
  });

  // Authenticated operator: create or update own doctor profile
  router.put('/me', requireAuth, requireRole('operator'), async (req, res, next) => {
    try {
      const parsed = upsertDoctorProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid doctor profile payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const deptExists = await Department.findOne({
        slug: parsed.data.departmentSlug.toLowerCase(),
        isActive: true,
      }).lean();

      if (!deptExists) {
        res.status(400).json({
          success: false,
          message: 'Selected department does not exist or is inactive.',
        });
        return;
      }

      const safeFields = {
        fullName: parsed.data.fullName,
        ...(parsed.data.profileImage !== undefined
          ? { profileImage: parsed.data.profileImage || undefined }
          : {}),
        departmentSlug: parsed.data.departmentSlug.toLowerCase(),
        specialty: parsed.data.specialty,
        qualifications: parsed.data.qualifications,
        experienceYears: parsed.data.experienceYears,
        registrationNumber: parsed.data.registrationNumber,
        consultationFee: parsed.data.consultationFee,
        location: parsed.data.location,
        clinicName: parsed.data.clinicName,
        bio: parsed.data.bio,
        languages: parsed.data.languages,
        consultationType: parsed.data.consultationType,
        isActive: parsed.data.isActive,
      };

      const existing = await DoctorProfile.findOne({ userId: req.user!.id });
      if (existing) {
        Object.assign(existing, safeFields);
        await existing.save();
        res.status(200).json({ success: true, data: existing });
        return;
      }

      const created = await DoctorProfile.create({
        ...safeFields,
        userId: req.user!.id,
        verificationStatus: 'pending',
        averageRating: 0,
        reviewCount: 0,
      });

      res.status(201).json({ success: true, data: created });
    } catch (error) {
      next(error);
    }
  });

  // Public single verified doctor profile
  router.get('/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const profile = await DoctorProfile.findOne(
        {
          _id: id,
          verificationStatus: 'verified',
          isActive: true,
          isAccountSuspended: { $ne: true },
        },
        PUBLIC_DOCTOR_PROJECTION,
      ).lean();

      if (!profile) {
        res.status(404).json({ success: false, message: 'Verified doctor not found.' });
        return;
      }

      res.status(200).json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createAdminDoctorRouter(
  db: Db,
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('admin'));

  router.get('/', async (req, res, next) => {
    try {
      const parsed = adminDoctorQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid doctor query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const {
        search,
        specialty,
        department,
        verificationStatus,
        consultationType,
        isActive,
        page,
        limit,
      } = parsed.data;

      const filter: Record<string, unknown> = {};
      if (search) {
        filter.fullName = new RegExp(escapeRegex(search), 'i');
      }
      if (specialty) {
        filter.specialty = new RegExp(escapeRegex(specialty), 'i');
      }
      if (department) {
        filter.departmentSlug = department.toLowerCase();
      }
      if (verificationStatus) {
        filter.verificationStatus = verificationStatus;
      }
      if (consultationType) {
        filter.consultationType = consultationType;
      }
      if (isActive !== undefined) {
        filter.isActive = isActive;
      }

      const skip = (page - 1) * limit;
      const [doctors, total] = await Promise.all([
        DoctorProfile.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        DoctorProfile.countDocuments(filter),
      ]);

      res.status(200).json({
        success: true,
        data: doctors,
        pagination: buildPaginationMetadata(page, limit, total),
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id/verify', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const parsed = verifyDoctorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid verification status.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const updated = await DoctorProfile.findByIdAndUpdate(
        id,
        { verificationStatus: parsed.data.verificationStatus },
        { new: true },
      ).lean();

      if (!updated) {
        res.status(404).json({ success: false, message: 'Doctor profile not found.' });
        return;
      }

      const userFilters: Record<string, unknown>[] = [{ id: updated.userId }];
      if (ObjectId.isValid(updated.userId)) {
        userFilters.push({ _id: new ObjectId(updated.userId) });
      }
      await db.collection('user').updateOne(
        { $or: userFilters },
        { $set: { verificationStatus: parsed.data.verificationStatus, updatedAt: new Date() } },
      );

      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
