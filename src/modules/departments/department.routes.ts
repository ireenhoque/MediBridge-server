import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { buildPaginationMetadata, escapeRegex } from '../../utils/pagination.js';
import { Department } from './department.model.js';
import {
  adminDepartmentQuerySchema,
  createDepartmentSchema,
  updateDepartmentSchema,
} from './department.validation.js';

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function createPublicDepartmentRouter(): Router {
  const router = Router();

  router.get('/', async (_req, res, next) => {
    try {
      const departments = await Department.find({ isActive: true }).sort({ name: 1 }).lean();
      res.status(200).json({
        success: true,
        data: departments,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createAdminDepartmentRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('admin'));

  router.get('/', async (req, res, next) => {
    try {
      const parsed = adminDepartmentQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid department query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { search, isActive, page, limit } = parsed.data;
      const filter: Record<string, unknown> = {};
      if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        filter.$or = [{ name: regex }, { slug: regex }];
      }
      if (isActive !== undefined) {
        filter.isActive = isActive;
      }

      const skip = (page - 1) * limit;
      const [departments, total] = await Promise.all([
        Department.find(filter)
          .sort({ name: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Department.countDocuments(filter),
      ]);

      res.status(200).json({
        success: true,
        data: departments,
        pagination: buildPaginationMetadata(page, limit, total),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const parsed = createDepartmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid department payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const slug = parsed.data.slug ?? toSlug(parsed.data.name);
      const duplicate = await Department.findOne({
        $or: [{ name: parsed.data.name }, { slug }],
      }).lean();

      if (duplicate) {
        res.status(409).json({
          success: false,
          message: 'A department with this name or slug already exists.',
        });
        return;
      }

      const department = await Department.create({
        ...parsed.data,
        slug,
      });

      res.status(201).json({
        success: true,
        data: department,
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid department ID.' });
        return;
      }

      const parsed = updateDepartmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid department update payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const updateData = { ...parsed.data };
      if (updateData.name && !updateData.slug) {
        updateData.slug = toSlug(updateData.name);
      }

      if (updateData.name || updateData.slug) {
        const orConditions: Record<string, unknown>[] = [];
        if (updateData.name) orConditions.push({ name: updateData.name });
        if (updateData.slug) orConditions.push({ slug: updateData.slug });

        const duplicate = await Department.findOne({
          _id: { $ne: id },
          $or: orConditions,
        }).lean();

        if (duplicate) {
          res.status(409).json({
            success: false,
            message: 'Another department with this name or slug already exists.',
          });
          return;
        }
      }

      const updated = await Department.findByIdAndUpdate(id, updateData, {
        new: true,
        runValidators: true,
      }).lean();

      if (!updated) {
        res.status(404).json({ success: false, message: 'Department not found.' });
        return;
      }

      res.status(200).json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
