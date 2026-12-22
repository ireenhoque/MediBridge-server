import { fromNodeHeaders } from 'better-auth/node';
import type { NextFunction, Request, Response } from 'express';
import { ObjectId, type Db } from 'mongodb';
import { isSessionInvalidated, type AuthInstance } from '../config/auth.js';
import {
  USER_ROLES,
  type AccountStatus,
  type UserRole,
  type VerificationStatus,
} from '../types/auth.js';

function normalizeRole(value: unknown): UserRole {
  if (typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value)) {
    return value as UserRole;
  }
  return 'patient';
}

function normalizeVerificationStatus(value: unknown): VerificationStatus {
  if (value === 'pending' || value === 'verified' || value === 'rejected' || value === 'none') {
    return value;
  }
  return 'none';
}

function normalizeAccountStatus(value: unknown): AccountStatus {
  return value === 'suspended' ? 'suspended' : 'active';
}

export function createAuthGuards(auth: AuthInstance, db: Db) {
  const requireAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
      });

      if (!session || !session.user) {
        res.status(401).json({
          success: false,
          message: 'Authentication required.',
        });
        return;
      }

      const userId = session.user.id;
      const filters: Record<string, unknown>[] = [{ id: userId }];
      if (ObjectId.isValid(userId)) {
        filters.push({ _id: new ObjectId(userId) });
      }

      const dbUser = await db.collection('user').findOne({ $or: filters });
      if (!dbUser) {
        res.status(401).json({
          success: false,
          message: 'Authenticated user record not found.',
        });
        return;
      }

      const accountStatus = normalizeAccountStatus(dbUser.accountStatus);
      if (accountStatus === 'suspended') {
        res.status(403).json({
          success: false,
          message: 'Your account has been suspended. Please contact support.',
        });
        return;
      }

      if (isSessionInvalidated(session.session.createdAt, dbUser.sessionsInvalidatedAt)) {
        res.status(401).json({
          success: false,
          message: 'Your session has been invalidated. Please sign in again.',
        });
        return;
      }

      req.user = {
        id: userId,
        name: String(dbUser.name ?? session.user.name ?? ''),
        email: String(dbUser.email ?? session.user.email ?? ''),
        role: normalizeRole(dbUser.role),
        verificationStatus: normalizeVerificationStatus(dbUser.verificationStatus),
        accountStatus,
        image: (dbUser.image as string | null | undefined) ?? session.user.image ?? null,
        emailVerified: Boolean(dbUser.emailVerified ?? session.user.emailVerified),
      };
      req.sessionId = session.session.id;

      next();
    } catch (error) {
      next(error);
    }
  };

  const requireRole = (...allowedRoles: UserRole[]) => {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (!req.user) {
        res.status(401).json({
          success: false,
          message: 'Authentication required.',
        });
        return;
      }

      if (!allowedRoles.includes(req.user.role)) {
        res.status(403).json({
          success: false,
          message: 'You do not have permission to access this resource.',
        });
        return;
      }

      next();
    };
  };

  return { requireAuth, requireRole };
}
