import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface ISavedSpecialist extends Document {
  patientId: string;
  doctorId: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const savedSpecialistSchema = new Schema<ISavedSpecialist>(
  {
    patientId: { type: String, required: true, index: true },
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: 'DoctorProfile',
      required: true,
    },
  },
  { timestamps: true },
);

// Prevent duplicate saved specialists per patient at database level
savedSpecialistSchema.index({ patientId: 1, doctorId: 1 }, { unique: true });

export const SavedSpecialist =
  mongoose.models.SavedSpecialist ||
  mongoose.model<ISavedSpecialist>('SavedSpecialist', savedSpecialistSchema);
