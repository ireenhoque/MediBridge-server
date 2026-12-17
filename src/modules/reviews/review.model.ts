import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IReview extends Document {
  patientId: string;
  patientName: string;
  doctorId: Types.ObjectId;
  appointmentId: Types.ObjectId;
  rating: number;
  comment: string;
  createdAt: Date;
  updatedAt: Date;
}

const reviewSchema = new Schema<IReview>(
  {
    patientId: { type: String, required: true, index: true },
    patientName: { type: String, required: true, trim: true },
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: 'DoctorProfile',
      required: true,
    },
    appointmentId: {
      type: Schema.Types.ObjectId,
      ref: 'Appointment',
      required: true,
    },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, trim: true, maxlength: 1000 },
  },
  { timestamps: true },
);

// Enforce one review per appointment at database level
reviewSchema.index({ appointmentId: 1 }, { unique: true });
reviewSchema.index({ doctorId: 1, createdAt: -1 });

export const Review =
  mongoose.models.Review || mongoose.model<IReview>('Review', reviewSchema);
