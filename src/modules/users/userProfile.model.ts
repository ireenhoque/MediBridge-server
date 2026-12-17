import mongoose, { Schema, type Document } from 'mongoose';
import { USER_ROLES, type UserRole, type VerificationStatus } from '../../types/auth.js';

export interface IUserProfile extends Document {
  userId: string;
  role: UserRole;
  verificationStatus: VerificationStatus;
  phone?: string;
  bio?: string;
  avatarUrl?: string;
  createdAt: Date;
  updatedAt: Date;
}

const userProfileSchema = new Schema<IUserProfile>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    role: { type: String, enum: USER_ROLES, default: 'patient', required: true },
    verificationStatus: {
      type: String,
      enum: ['none', 'pending', 'verified', 'rejected'],
      default: 'none',
      required: true,
    },
    phone: { type: String, trim: true },
    bio: { type: String, trim: true, maxlength: 1000 },
    avatarUrl: { type: String, trim: true },
  },
  { timestamps: true },
);

export const UserProfile =
  mongoose.models.UserProfile || mongoose.model<IUserProfile>('UserProfile', userProfileSchema);
