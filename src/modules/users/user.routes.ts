import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { USER_ROLES } from '../../types/auth.js';
import {
  booleanQuerySchema,
  buildPaginationMetadata,
  escapeRegex,
  paginationQuerySchema,
} from '../../utils/pagination.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import {
  createImgbbGateway,
  hasValidImageMagicBytes,
  ImageUploadServiceError,
  isAllowedImageMimeType,
  MAX_PROFILE_IMAGE_BYTES,
  MAX_PROFILE_IMAGE_SIZE_LABEL,
  type ImageUploadGateway,
} from './imgbb.service.js';
import { UserProfile } from './userProfile.model.js';

const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  phone: z.string().trim().max(30).optional(),
  bio: z.string().trim().max(1000).optional(),
});

const adminUserListQuerySchema = paginationQuerySchema
  .extend({
    search: z.string().trim().max(100).optional(),
    role: z.enum(USER_ROLES).optional(),
    emailVerified: booleanQuerySchema.optional(),
    verificationStatus: z.enum(['none', 'pending', 'verified', 'rejected']).optional(),
  })
  .strict();

export function createUserRouter(
  db: Db,
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
  imageUploadGateway: ImageUploadGateway = createImgbbGateway(),
): Router {
  const router = Router();
  const rawImageParser = express.raw({
    type: '*/*',
    limit: MAX_PROFILE_IMAGE_BYTES,
  });

  const parseRawImageBody: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
    rawImageParser(req, res, (err: unknown) => {
      if (err) {
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status?: number }).status)
            : 400;
        if (status === 413) {
          res.status(413).json({
            success: false,
            message: `Image file size must not exceed ${MAX_PROFILE_IMAGE_SIZE_LABEL}.`,
          });
          return;
        }
        res.status(400).json({
          success: false,
          message: 'Invalid image upload request.',
        });
        return;
      }
      next();
    });
  };

  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      const user = req.user!;
      const profile = await UserProfile.findOne({ userId: user.id }).lean();
      res.status(200).json({
        success: true,
        data: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          verificationStatus: user.verificationStatus,
          image: user.image ?? null,
          emailVerified: user.emailVerified,
          phone: profile?.phone ?? '',
          bio: profile?.bio ?? '',
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/profile', requireAuth, async (req, res, next) => {
    try {
      const parsed = updateProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid profile update payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const user = req.user!;
      if (parsed.data.name) {
        const filters: Record<string, unknown>[] = [{ id: user.id }];
        if (ObjectId.isValid(user.id)) {
          filters.push({ _id: new ObjectId(user.id) });
        }
        await db.collection('user').updateOne(
          { $or: filters },
          { $set: { name: parsed.data.name, updatedAt: new Date() } },
        );
      }

      const profile = await UserProfile.findOneAndUpdate(
        { userId: user.id },
        {
          userId: user.id,
          role: user.role,
          verificationStatus: user.verificationStatus,
          ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone } : {}),
          ...(parsed.data.bio !== undefined ? { bio: parsed.data.bio } : {}),
        },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).lean();

      res.status(200).json({
        success: true,
        data: {
          id: user.id,
          name: parsed.data.name ?? user.name,
          email: user.email,
          role: user.role,
          verificationStatus: user.verificationStatus,
          image: user.image ?? null,
          phone: profile?.phone ?? '',
          bio: profile?.bio ?? '',
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/profile-image',
    requireAuth,
    parseRawImageBody,
    async (req, res, next) => {
      try {
        const rawContentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (!isAllowedImageMimeType(rawContentType)) {
          res.status(400).json({
            success: false,
            message: 'Unsupported image format. Please upload a JPEG, PNG, or WebP image.',
          });
          return;
        }

        const buffer = Buffer.isBuffer(req.body) ? req.body : null;
        if (!buffer || buffer.length === 0) {
          res.status(400).json({
            success: false,
            message: 'Please select an image file to upload.',
          });
          return;
        }

        if (buffer.length > MAX_PROFILE_IMAGE_BYTES) {
          res.status(413).json({
            success: false,
            message: `Image file size must not exceed ${MAX_PROFILE_IMAGE_SIZE_LABEL}.`,
          });
          return;
        }

        if (!hasValidImageMagicBytes(buffer, rawContentType)) {
          res.status(400).json({
            success: false,
            message: 'Uploaded file contents do not match a valid JPEG, PNG, or WebP image.',
          });
          return;
        }

        const uploaded = await imageUploadGateway.uploadImage({
          buffer,
          mimeType: rawContentType,
        });

        const user = req.user!;
        const filters: Record<string, unknown>[] = [{ id: user.id }];
        if (ObjectId.isValid(user.id)) {
          filters.push({ _id: new ObjectId(user.id) });
        }

        await db.collection('user').updateOne(
          { $or: filters },
          { $set: { image: uploaded.url, updatedAt: new Date() } },
        );

        if (user.role === 'operator') {
          await DoctorProfile.findOneAndUpdate(
            { userId: user.id },
            { $set: { profileImage: uploaded.url } },
          );
        }

        res.status(200).json({
          success: true,
          data: {
            imageUrl: uploaded.url,
          },
        });
      } catch (error) {
        if (error instanceof ImageUploadServiceError) {
          res.status(error.statusCode).json({
            success: false,
            message: error.message,
          });
          return;
        }
        next(error);
      }
    },
  );

  // Admin: list users safely (excluding sensitive auth fields)
  router.get('/admin/list', requireAuth, requireRole('admin'), async (req, res, next) => {
    try {
      const parsed = adminUserListQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid user query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { search, role, emailVerified, verificationStatus, page, limit } = parsed.data;
      const filter: Record<string, unknown> = {};
      if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        filter.$or = [{ name: regex }, { email: regex }];
      }
      if (role) {
        filter.role = role;
      }
      if (emailVerified !== undefined) {
        filter.emailVerified = emailVerified;
      }
      if (verificationStatus) {
        filter.verificationStatus = verificationStatus;
      }

      const collection = db.collection('user');
      const skip = (page - 1) * limit;
      const [users, total] = await Promise.all([
        collection
          .find(filter, {
            projection: {
              _id: 1,
              id: 1,
              name: 1,
              email: 1,
              role: 1,
              verificationStatus: 1,
              emailVerified: 1,
              createdAt: 1,
            },
          })
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .toArray(),
        collection.countDocuments(filter),
      ]);

      res.status(200).json({
        success: true,
        data: users.map((u) => ({
          id: String(u.id ?? u._id),
          name: String(u.name ?? ''),
          email: String(u.email ?? ''),
          role: String(u.role ?? 'patient'),
          verificationStatus: String(u.verificationStatus ?? 'none'),
          emailVerified: Boolean(u.emailVerified),
          createdAt: u.createdAt ?? null,
        })),
        pagination: buildPaginationMetadata(page, limit, total),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
