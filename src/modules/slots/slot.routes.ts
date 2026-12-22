import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorAvailability } from '../availability/availability.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { generateDaySlots, zonedDateMinutesToUtc } from './slot.utils.js';

const dateQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Query parameter date must be YYYY-MM-DD.'),
});

function getAllowedConsultationTypes(
  type: 'in-person' | 'online' | 'both',
): Array<'in-person' | 'online'> {
  if (type === 'both') return ['online', 'in-person'];
  return [type];
}

export function createSlotRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();

  // Operator: inspect own generated slots for a date
  router.get('/my', requireAuth, requireRole('operator'), async (req, res, next) => {
    try {
      const parsed = dateQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid date query parameter.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const doctor = await DoctorProfile.findOne({ userId: req.user!.id }).lean();
      if (!doctor) {
        res.status(404).json({ success: false, message: 'Doctor profile not found.' });
        return;
      }

      const availability = await DoctorAvailability.findOne({ doctorId: doctor._id }).lean();
      if (!availability) {
        res.status(200).json({
          success: true,
          data: {
            date: parsed.data.date,
            timezone: 'Asia/Dhaka',
            consultationTypes: getAllowedConsultationTypes(doctor.consultationType),
            slots: [],
          },
        });
        return;
      }

      const dayStart = zonedDateMinutesToUtc(parsed.data.date, 0, availability.timezone);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

      const booked = await Appointment.find({
        doctorId: doctor._id,
        status: { $in: ['pending', 'confirmed'] },
        slotStart: { $gte: dayStart, $lt: dayEnd },
      })
        .select('slotStart')
        .lean();

      const bookedSet = new Set(booked.map((b) => new Date(b.slotStart).getTime()));
      const slots = generateDaySlots(availability, parsed.data.date, bookedSet);

      res.status(200).json({
        success: true,
        data: {
          date: parsed.data.date,
          timezone: availability.timezone,
          consultationTypes: getAllowedConsultationTypes(doctor.consultationType),
          slots,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Public: view available 30-min slots for a verified, active doctor
  router.get('/doctor/:doctorId', async (req, res, next) => {
    try {
      const doctorId = String(req.params.doctorId);
      if (!Types.ObjectId.isValid(doctorId)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const parsed = dateQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid date query parameter.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const doctor = await DoctorProfile.findOne({
        _id: doctorId,
        verificationStatus: 'verified',
        isActive: true,
        isAccountSuspended: { $ne: true },
      }).lean();

      if (!doctor) {
        res.status(404).json({ success: false, message: 'Verified doctor not found.' });
        return;
      }

      const availability = await DoctorAvailability.findOne({ doctorId: doctor._id }).lean();
      if (!availability) {
        res.status(200).json({
          success: true,
          data: {
            doctorId,
            date: parsed.data.date,
            timezone: 'Asia/Dhaka',
            consultationTypes: getAllowedConsultationTypes(doctor.consultationType),
            availabilityConfigured: false,
            slots: [],
            bookedSlots: [],
          },
        });
        return;
      }

      const dayStart = zonedDateMinutesToUtc(parsed.data.date, 0, availability.timezone);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

      const booked = await Appointment.find({
        doctorId: doctor._id,
        status: { $in: ['pending', 'confirmed'] },
        slotStart: { $gte: dayStart, $lt: dayEnd },
      })
        .select('slotStart')
        .lean();

      const bookedSet = new Set(booked.map((b) => new Date(b.slotStart).getTime()));
      const allDaySlots = generateDaySlots(availability, parsed.data.date, new Set());
      const slots = allDaySlots.filter((s) => !bookedSet.has(new Date(s.startTime).getTime()));
      const bookedSlots = allDaySlots.filter((s) => bookedSet.has(new Date(s.startTime).getTime()));

      res.status(200).json({
        success: true,
        data: {
          doctorId,
          date: parsed.data.date,
          timezone: availability.timezone,
          consultationTypes: getAllowedConsultationTypes(doctor.consultationType),
          availabilityConfigured: true,
          slots,
          bookedSlots,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
