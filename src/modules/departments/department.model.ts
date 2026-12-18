import mongoose, { Schema, type Document } from 'mongoose';

export type DepartmentIconName =
  | 'heart'
  | 'brain'
  | 'baby'
  | 'sparkles'
  | 'bone'
  | 'stethoscope';

export interface IDepartment extends Document {
  name: string;
  slug: string;
  description: string;
  iconName: DepartmentIconName;
  commonConditions: string[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const departmentSchema = new Schema<IDepartment>(
  {
    name: { type: String, required: true, unique: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, required: true, trim: true },
    iconName: {
      type: String,
      enum: ['heart', 'brain', 'baby', 'sparkles', 'bone', 'stethoscope'],
      default: 'stethoscope',
    },
    commonConditions: { type: [String], default: [] },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true },
);

// Admin listing: filter by active status while sorting alphabetically by name.
departmentSchema.index({ isActive: 1, name: 1, _id: 1 });

export const Department =
  mongoose.models.Department || mongoose.model<IDepartment>('Department', departmentSchema);
