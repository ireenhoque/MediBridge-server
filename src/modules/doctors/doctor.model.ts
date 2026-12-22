import mongoose, { Schema, type Document } from 'mongoose';

export type DoctorVerificationStatus = 'pending' | 'verified' | 'rejected';
export type ConsultationType = 'in-person' | 'online' | 'both';

export interface IDoctorProfile extends Document {
  userId: string;
  fullName: string;
  profileImage?: string;
  departmentSlug: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  registrationNumber: string;
  consultationFee: number;
  location: string;
  clinicName: string;
  bio: string;
  languages: string[];
  consultationType: ConsultationType;
  verificationStatus: DoctorVerificationStatus;
  isActive: boolean;
  isAccountSuspended: boolean;
  averageRating: number;
  reviewCount: number;
  createdAt: Date;
  updatedAt: Date;
}

const doctorProfileSchema = new Schema<IDoctorProfile>(
  {
    userId: { type: String, required: true, unique: true, index: true },
    fullName: { type: String, required: true, trim: true },
    profileImage: { type: String, trim: true },
    departmentSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    specialty: { type: String, required: true, trim: true },
    qualifications: { type: String, required: true, trim: true },
    experienceYears: { type: Number, required: true, min: 0, max: 70 },
    registrationNumber: { type: String, required: true, trim: true },
    consultationFee: { type: Number, required: true, min: 0, index: true },
    location: { type: String, required: true, trim: true, index: true },
    clinicName: { type: String, required: true, trim: true },
    bio: { type: String, required: true, trim: true, maxlength: 1500 },
    languages: { type: [String], default: ['English'] },
    consultationType: {
      type: String,
      enum: ['in-person', 'online', 'both'],
      default: 'both',
      required: true,
    },
    verificationStatus: {
      type: String,
      enum: ['pending', 'verified', 'rejected'],
      default: 'pending',
      index: true,
    },
    isActive: { type: Boolean, default: true, index: true },
    isAccountSuspended: { type: Boolean, default: false, index: true },
    averageRating: { type: Number, default: 0, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

doctorProfileSchema.index({ verificationStatus: 1, isActive: 1, departmentSlug: 1, consultationFee: 1 });
// Admin listing: default newest-first and verification-status-filtered newest-first.
doctorProfileSchema.index({ createdAt: -1, _id: -1 });
doctorProfileSchema.index({ verificationStatus: 1, createdAt: -1, _id: -1 });

export const DoctorProfile =
  mongoose.models.DoctorProfile ||
  mongoose.model<IDoctorProfile>('DoctorProfile', doctorProfileSchema);
