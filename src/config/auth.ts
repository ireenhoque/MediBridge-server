import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import type { Db, MongoClient } from 'mongodb';
import { PUBLIC_REGISTER_ROLES, type UserRole } from '../types/auth.js';
import { env, isGoogleOAuthConfigured } from './env.js';

export function validatePasswordStrength(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < 6) {
    return 'Password must be at least 6 characters long.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must contain at least one uppercase letter.';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must contain at least one lowercase letter.';
  }
  return null;
}

export function createAuth(db: Db, client?: MongoClient) {
  const isProd = env.NODE_ENV === 'production';

  return betterAuth({
    database: mongodbAdapter(db, client ? { client } : undefined),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: [env.CLIENT_URL],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      maxPasswordLength: 128,
    },
    ...(isGoogleOAuthConfigured
      ? {
          socialProviders: {
            google: {
              clientId: env.GOOGLE_CLIENT_ID!,
              clientSecret: env.GOOGLE_CLIENT_SECRET!,
            },
          },
        }
      : {}),
    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'patient',
          input: true,
        },
        verificationStatus: {
          type: 'string',
          required: false,
          defaultValue: 'none',
          input: false,
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/update-user') {
          const updateBody = (ctx.body ?? {}) as Record<string, unknown>;
          if ('role' in updateBody || 'verificationStatus' in updateBody) {
            throw new APIError('FORBIDDEN', {
              message: 'Changing your own role or verification status is not allowed.',
            });
          }
          return;
        }

        if (ctx.path !== '/sign-up/email') {
          return;
        }

        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const passwordError = validatePasswordStrength(body.password);
        if (passwordError) {
          throw new APIError('BAD_REQUEST', { message: passwordError });
        }

        const requestedRole = body.role;
        if (requestedRole !== undefined) {
          if (requestedRole === 'admin') {
            throw new APIError('FORBIDDEN', {
              message: 'Public registration as admin is not allowed.',
            });
          }

          if (
            typeof requestedRole !== 'string' ||
            !(PUBLIC_REGISTER_ROLES as readonly string[]).includes(requestedRole)
          ) {
            throw new APIError('BAD_REQUEST', {
              message: 'Invalid registration role. Must be patient or operator.',
            });
          }
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const roleValue = (user as Record<string, unknown>).role as UserRole | undefined;
            const safeRole: UserRole =
              roleValue === 'operator' || roleValue === 'admin' ? roleValue : 'patient';

            return {
              data: {
                ...user,
                role: safeRole,
                verificationStatus: safeRole === 'operator' ? 'pending' : 'none',
              },
            };
          },
        },
        update: {
          before: async (user) => {
            if ('role' in user || 'verificationStatus' in user) {
              throw new APIError('FORBIDDEN', {
                message:
                  'User role and verification status cannot be modified through self-service profile updates.',
              });
            }
          },
        },
      },
    },
    advanced: {
      useSecureCookies: isProd,
      defaultCookieAttributes: {
        sameSite: isProd ? 'none' : 'lax',
        httpOnly: true,
        secure: isProd,
      },
    },
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;
