import mongoose, { Schema, type Document } from 'mongoose';
import type { AccountStatus, UserRole } from '../../types/auth.js';

export interface IAccountStatusAudit extends Document {
  targetUserId: string;
  targetRole: UserRole;
  action: 'suspend' | 'reactivate';
  previousStatus: AccountStatus;
  newStatus: AccountStatus;
  reason?: string;
  actorAdminId: string;
  actorAdminEmail: string;
  createdAt: Date;
  updatedAt: Date;
}

const accountStatusAuditSchema = new Schema<IAccountStatusAudit>(
  {
    targetUserId: { type: String, required: true, index: true },
    targetRole: {
      type: String,
      enum: ['patient', 'operator', 'admin'],
      required: true,
    },
    action: {
      type: String,
      enum: ['suspend', 'reactivate'],
      required: true,
    },
    previousStatus: {
      type: String,
      enum: ['active', 'suspended'],
      required: true,
    },
    newStatus: {
      type: String,
      enum: ['active', 'suspended'],
      required: true,
    },
    reason: { type: String, trim: true, maxlength: 500 },
    actorAdminId: { type: String, required: true, index: true },
    actorAdminEmail: { type: String, required: true, trim: true },
  },
  { timestamps: true },
);

accountStatusAuditSchema.index({ targetUserId: 1, createdAt: -1 });

export const AccountStatusAudit =
  mongoose.models.AccountStatusAudit ||
  mongoose.model<IAccountStatusAudit>('AccountStatusAudit', accountStatusAuditSchema);
