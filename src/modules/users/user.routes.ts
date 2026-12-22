import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ObjectId, type ClientSession, type Db } from 'mongodb';
import mongoose from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../middlewares/errorHandler.js';
import { ACCOUNT_STATUSES, USER_ROLES, type AccountStatus, type UserRole } from '../../types/auth.js';
import {
  booleanQuerySchema,
  buildPaginationMetadata,
  escapeRegex,
  paginationQuerySchema,
} from '../../utils/pagination.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { AccountStatusAudit } from './accountStatusAudit.model.js';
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
    accountStatus: z.enum(ACCOUNT_STATUSES).optional(),
  })
  .strict();

const updateUserAccountStatusSchema = z
  .object({
    accountStatus: z.enum(ACCOUNT_STATUSES),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

function normalizeAccountStatus(value: unknown): AccountStatus {
  return value === 'suspended' ? 'suspended' : 'active';
}

function buildUserIdFilters(id: string): Record<string, unknown>[] {
  const filters: Record<string, unknown>[] = [{ id }];
  if (ObjectId.isValid(id)) {
    filters.push({ _id: new ObjectId(id) });
  }
  return filters;
}

function buildSessionUserIds(userIds: string[]): Array<string | ObjectId> {
  const sessionUserIds: Array<string | ObjectId> = [...userIds];
  for (const candidate of userIds) {
    if (ObjectId.isValid(candidate)) {
      sessionUserIds.push(new ObjectId(candidate));
    }
  }
  return sessionUserIds;
}

function isMongoWriteConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { code?: number; codeName?: string };
  return err.code === 112 || err.codeName === 'WriteConflict';
}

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
          accountStatus: user.accountStatus,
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
          accountStatus: user.accountStatus,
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

      const {
        search,
        role,
        emailVerified,
        verificationStatus,
        accountStatus,
        page,
        limit,
      } = parsed.data;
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
      if (accountStatus === 'suspended') {
        filter.accountStatus = 'suspended';
      } else if (accountStatus === 'active') {
        filter.accountStatus = { $ne: 'suspended' };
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
              accountStatus: 1,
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
          accountStatus: normalizeAccountStatus(u.accountStatus),
          emailVerified: Boolean(u.emailVerified),
          createdAt: u.createdAt ?? null,
        })),
        pagination: buildPaginationMetadata(page, limit, total),
      });
    } catch (error) {
      next(error);
    }
  });

  // Admin: suspend or reactivate a Patient or Doctor account
  router.patch('/admin/:id/status', requireAuth, requireRole('admin'), async (req, res, next) => {
    try {
      const targetParamId = String(req.params.id ?? '').trim();
      if (!targetParamId || targetParamId.length > 128) {
        res.status(400).json({
          success: false,
          message: 'Invalid user ID.',
        });
        return;
      }

      const parsed = updateUserAccountStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid account status payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const collection = db.collection('user');
      const mongoClient = mongoose.connection.getClient();
      const mongoSession = mongoClient.startSession();
      const dbSession = mongoSession as unknown as ClientSession;

      let targetId = '';
      let targetRole: UserRole = 'patient';
      let targetUserRecord: Record<string, unknown> | null = null;
      let nextStatusValue: AccountStatus = parsed.data.accountStatus;
      let doctorUserIds: string[] = [];

      try {
        mongoSession.startTransaction();

        const targetUser = await collection.findOne(
          { $or: buildUserIdFilters(targetParamId) },
          { session: dbSession },
        );
        if (!targetUser) {
          await mongoSession.abortTransaction();
          res.status(404).json({
            success: false,
            message: 'User account not found.',
          });
          return;
        }

        targetUserRecord = targetUser as Record<string, unknown>;
        targetId = String(targetUser.id ?? targetUser._id);
        targetRole = String(targetUser.role ?? 'patient') as UserRole;
        const previousStatus = normalizeAccountStatus(targetUser.accountStatus);
        const nextStatus = parsed.data.accountStatus;
        nextStatusValue = nextStatus;

        if (targetId === req.user!.id && nextStatus === 'suspended') {
          await mongoSession.abortTransaction();
          res.status(400).json({
            success: false,
            message: 'Administrators cannot suspend their own account.',
          });
          return;
        }

        if (targetRole === 'admin') {
          if (nextStatus === 'suspended') {
            const activeAdminCount = await collection.countDocuments(
              {
                role: 'admin',
                accountStatus: { $ne: 'suspended' },
              },
              { session: dbSession },
            );
            if (activeAdminCount <= 1) {
              await mongoSession.abortTransaction();
              res.status(400).json({
                success: false,
                message: 'Cannot suspend the last active administrator.',
              });
              return;
            }
          }
          await mongoSession.abortTransaction();
          res.status(400).json({
            success: false,
            message: 'Only patient and doctor accounts can be suspended or reactivated.',
          });
          return;
        }

        if (targetRole !== 'patient' && targetRole !== 'operator') {
          await mongoSession.abortTransaction();
          res.status(400).json({
            success: false,
            message: 'Unsupported user role for status management.',
          });
          return;
        }

        if (previousStatus === nextStatus) {
          await mongoSession.abortTransaction();
          res.status(200).json({
            success: true,
            message:
              nextStatus === 'suspended'
                ? 'Account is already suspended.'
                : 'Account is already active.',
            data: {
              id: targetId,
              name: String(targetUser.name ?? ''),
              email: String(targetUser.email ?? ''),
              role: targetRole,
              verificationStatus: String(targetUser.verificationStatus ?? 'none'),
              accountStatus: nextStatus,
              emailVerified: Boolean(targetUser.emailVerified),
              createdAt: targetUser.createdAt ?? null,
            },
          });
          return;
        }

        doctorUserIds = Array.from(
          new Set([targetId, targetParamId, String(targetUser._id)]),
        );
        const sessionUserIds = buildSessionUserIds(doctorUserIds);

        // On reactivation, purge all lingering sessions before allowing the account to become active.
        if (nextStatus === 'active') {
          try {
            await db.collection('session').deleteMany(
              { userId: { $in: sessionUserIds } },
              { session: dbSession },
            );
          } catch (sessionError) {
            console.error(
              `[AccountStatus] Failed to purge lingering sessions before reactivating ${targetId} (${targetRole}):`,
              sessionError,
            );
            throw new AppError(
              'Failed to purge lingering sessions. Account reactivation aborted.',
              500,
            );
          }

          // Ensure newly created sessions after reactivation have createdAt strictly greater than sessionsInvalidatedAt.
          if (targetUser.sessionsInvalidatedAt) {
            const invalidatedMs = new Date(
              targetUser.sessionsInvalidatedAt as string | number | Date,
            ).getTime();
            if (!Number.isNaN(invalidatedMs) && Date.now() <= invalidatedMs) {
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
          }
        }

        const expectedStatusFilter: Record<string, unknown> =
          previousStatus === 'suspended'
            ? { accountStatus: 'suspended' }
            : { accountStatus: { $ne: 'suspended' } };

        const currentVersion =
          typeof targetUser.accountStatusVersion === 'number'
            ? targetUser.accountStatusVersion
            : 0;
        const expectedVersionFilter: Record<string, unknown> =
          typeof targetUser.accountStatusVersion === 'number'
            ? { accountStatusVersion: currentVersion }
            : {
                $or: [
                  { accountStatusVersion: { $exists: false } },
                  { accountStatusVersion: null },
                ],
              };

        const now = new Date();
        const updateResult = await collection.updateOne(
          {
            $and: [
              { $or: buildUserIdFilters(targetId) },
              expectedStatusFilter,
              expectedVersionFilter,
            ],
          },
          {
            $set: {
              accountStatus: nextStatus,
              accountStatusVersion: currentVersion + 1,
              updatedAt: now,
              ...(nextStatus === 'suspended' ? { sessionsInvalidatedAt: now } : {}),
            },
          },
          { session: dbSession },
        );

        if (updateResult.matchedCount === 0) {
          await mongoSession.abortTransaction();
          res.status(409).json({
            success: false,
            message: 'Account status was updated by another request. Please refresh and try again.',
          });
          return;
        }

        if (targetRole === 'operator') {
          await DoctorProfile.updateMany(
            { userId: { $in: doctorUserIds } },
            { $set: { isAccountSuspended: nextStatus === 'suspended' } },
            { session: mongoSession },
          );
        }

        await AccountStatusAudit.create(
          [
            {
              targetUserId: targetId,
              targetRole,
              action: nextStatus === 'suspended' ? 'suspend' : 'reactivate',
              previousStatus,
              newStatus: nextStatus,
              ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
              actorAdminId: req.user!.id,
              actorAdminEmail: req.user!.email,
            },
          ],
          { session: mongoSession },
        );

        await mongoSession.commitTransaction();
      } catch (err) {
        if (mongoSession.inTransaction()) {
          await mongoSession.abortTransaction().catch(() => undefined);
        }
        if (isMongoWriteConflict(err)) {
          res.status(409).json({
            success: false,
            message: 'Account status was updated by another request. Please refresh and try again.',
          });
          return;
        }
        throw err;
      } finally {
        await mongoSession.endSession().catch(() => undefined);
      }

      let sessionCleanupWarning: string | undefined;
      let sessionsRevoked: boolean | undefined;
      if (nextStatusValue === 'suspended') {
        const sessionUserIds = buildSessionUserIds(doctorUserIds);
        try {
          await db.collection('session').deleteMany({
            userId: { $in: sessionUserIds },
          });
          sessionsRevoked = true;
        } catch (sessionError) {
          sessionsRevoked = false;
          sessionCleanupWarning =
            'Account suspended, but active session cleanup failed. Existing sessions remain blocked by authentication checks.';
          console.error(
            `[AccountStatus] Account ${targetId} (${targetRole}) suspended, but active session deletion failed:`,
            sessionError,
          );
        }
      }

      res.status(200).json({
        success: true,
        message:
          sessionCleanupWarning ??
          (nextStatusValue === 'suspended'
            ? 'Account suspended successfully.'
            : 'Account reactivated successfully.'),
        ...(sessionsRevoked !== undefined ? { sessionsRevoked } : {}),
        ...(sessionCleanupWarning ? { warning: sessionCleanupWarning } : {}),
        data: {
          id: targetId,
          name: String(targetUserRecord!.name ?? ''),
          email: String(targetUserRecord!.email ?? ''),
          role: targetRole,
          verificationStatus: String(targetUserRecord!.verificationStatus ?? 'none'),
          accountStatus: nextStatusValue,
          emailVerified: Boolean(targetUserRecord!.emailVerified),
          createdAt: targetUserRecord!.createdAt ?? null,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
