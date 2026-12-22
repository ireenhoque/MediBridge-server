export const USER_ROLES = ['patient', 'operator', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PUBLIC_REGISTER_ROLES = ['patient', 'operator'] as const;
export type PublicRegisterRole = (typeof PUBLIC_REGISTER_ROLES)[number];

export type VerificationStatus = 'none' | 'pending' | 'verified' | 'rejected';

export const ACCOUNT_STATUSES = ['active', 'suspended'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  verificationStatus: VerificationStatus;
  accountStatus: AccountStatus;
  image?: string | null;
  emailVerified: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      sessionId?: string;
    }
  }
}
