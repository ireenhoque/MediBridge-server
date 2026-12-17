import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IBreakWindow {
  startTime: string; // HH:MM
  endTime: string; // HH:MM
}

export interface IDaySchedule {
  dayOfWeek: number; // 0 (Sunday) - 6 (Saturday)
  isWorking: boolean;
  startTime: string; // HH:MM
  endTime: string; // HH:MM
  breaks: IBreakWindow[];
}

export interface IDoctorAvailability extends Document {
  doctorId: Types.ObjectId;
  userId: string;
  timezone: string;
  weeklySchedule: IDaySchedule[];
  unavailableDates: string[]; // YYYY-MM-DD
  createdAt: Date;
  updatedAt: Date;
}

const breakWindowSchema = new Schema<IBreakWindow>(
  {
    startTime: { type: String, required: true },
    endTime: { type: String, required: true },
  },
  { _id: false },
);

const dayScheduleSchema = new Schema<IDaySchedule>(
  {
    dayOfWeek: { type: Number, required: true, min: 0, max: 6 },
    isWorking: { type: Boolean, default: false },
    startTime: { type: String, required: true },
    endTime: { type: String, required: true },
    breaks: { type: [breakWindowSchema], default: [] },
  },
  { _id: false },
);

const doctorAvailabilitySchema = new Schema<IDoctorAvailability>(
  {
    doctorId: {
      type: Schema.Types.ObjectId,
      ref: 'DoctorProfile',
      required: true,
      unique: true,
      index: true,
    },
    userId: { type: String, required: true, unique: true, index: true },
    timezone: { type: String, required: true, default: 'Asia/Dhaka' },
    weeklySchedule: { type: [dayScheduleSchema], required: true },
    unavailableDates: { type: [String], default: [] },
  },
  { timestamps: true },
);

export const DoctorAvailability =
  mongoose.models.DoctorAvailability ||
  mongoose.model<IDoctorAvailability>('DoctorAvailability', doctorAvailabilitySchema);
