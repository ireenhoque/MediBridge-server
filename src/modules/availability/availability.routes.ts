import { Router, type RequestHandler } from 'express';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { SLOT_DURATION_MINUTES, utcToZonedParts } from '../slots/slot.utils.js';
import { DoctorAvailability } from './availability.model.js';
import { timeToMinutes, upsertAvailabilitySchema } from './availability.validation.js';

export function createAvailabilityRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('operator'));

  router.get('/me', async (req, res, next) => {
    try {
      const doctor = await DoctorProfile.findOne({ userId: req.user!.id }).lean();
      if (!doctor) {
        res.status(404).json({
          success: false,
          message: 'Create your doctor profile before configuring availability.',
        });
        return;
      }

      const availability = await DoctorAvailability.findOne({ userId: req.user!.id }).lean();
      res.status(200).json({
        success: true,
        data: availability ?? null,
      });
    } catch (error) {
      next(error);
    }
  });

  router.put('/me', async (req, res, next) => {
    try {
      const doctor = await DoctorProfile.findOne({ userId: req.user!.id }).lean();
      if (!doctor) {
        res.status(404).json({
          success: false,
          message: 'Create your doctor profile before configuring availability.',
        });
        return;
      }

      const parsed = upsertAvailabilitySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid availability schedule.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { timezone, weeklySchedule, unavailableDates } = parsed.data;

      // Prevent availability changes from invalidating existing future active/confirmed appointments
      const now = new Date();
      const activeAppointments = await Appointment.find({
        doctorId: doctor._id,
        status: { $in: ['pending', 'confirmed'] },
        slotStart: { $gt: now },
      }).lean();

      for (const appt of activeAppointments) {
        const zoned = utcToZonedParts(new Date(appt.slotStart), timezone);
        if (unavailableDates.includes(zoned.dateStr)) {
          res.status(409).json({
            success: false,
            message: `Cannot mark ${zoned.dateStr} unavailable because you have an active appointment on that date.`,
          });
          return;
        }

        const dayCfg = weeklySchedule.find((d) => d.dayOfWeek === zoned.dayOfWeek);
        if (!dayCfg || !dayCfg.isWorking) {
          res.status(409).json({
            success: false,
            message: `Cannot disable working day for ${zoned.dateStr} because an active appointment exists.`,
          });
          return;
        }

        const workStart = timeToMinutes(dayCfg.startTime);
        const workEnd = timeToMinutes(dayCfg.endTime);
        const apptStartMin = zoned.minutesFromMidnight;
        const apptEndMin = apptStartMin + SLOT_DURATION_MINUTES;

        const withinHours = apptStartMin >= workStart && apptEndMin <= workEnd;
        const hitsBreak = dayCfg.breaks.some((brk) => {
          const bStart = timeToMinutes(brk.startTime);
          const bEnd = timeToMinutes(brk.endTime);
          return apptStartMin < bEnd && apptEndMin > bStart;
        });

        if (!withinHours || hitsBreak) {
          res.status(409).json({
            success: false,
            message: `Availability change conflicts with an existing active appointment on ${zoned.dateStr}.`,
          });
          return;
        }
      }

      const saved = await DoctorAvailability.findOneAndUpdate(
        { userId: req.user!.id },
        {
          doctorId: doctor._id,
          userId: req.user!.id,
          timezone,
          weeklySchedule,
          unavailableDates,
        },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).lean();

      res.status(200).json({
        success: true,
        data: saved,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
