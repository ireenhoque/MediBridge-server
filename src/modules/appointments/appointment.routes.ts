import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { buildPaginationMetadata, escapeRegex } from '../../utils/pagination.js';
import { DoctorAvailability } from '../availability/availability.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { cancelPendingPaymentsForAppointment } from '../payments/payment.service.js';
import type { StripeGateway } from '../payments/stripe.service.js';
import {
  SLOT_DURATION_MS,
  generateDaySlots,
  utcToZonedParts,
} from '../slots/slot.utils.js';
import { Appointment, type AppointmentStatus } from './appointment.model.js';
import {
  ALLOWED_OPERATOR_TRANSITIONS,
  adminAppointmentQuerySchema,
  createAppointmentSchema,
  parseDateQueryBoundary,
  updateAppointmentStatusSchema,
  updateConsultationSchema,
} from './appointment.validation.js';

export function createAppointmentRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
  stripeGateway?: StripeGateway,
): Router {
  const router = Router();
  router.use(requireAuth);

  // Patient: create appointment for an available 30-min future slot
  router.post('/', requireRole('patient'), async (req, res, next) => {
    try {
      const parsed = createAppointmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid appointment payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { doctorId, slotStart, consultationType, symptoms, contactPhone, medicalHistory } =
        parsed.data;
      if (!Types.ObjectId.isValid(doctorId)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const doctor = await DoctorProfile.findOne({
        _id: doctorId,
        verificationStatus: 'verified',
        isActive: true,
        isAccountSuspended: { $ne: true },
      }).lean();

      if (!doctor) {
        res.status(404).json({
          success: false,
          message: 'Verified active doctor not found.',
        });
        return;
      }

      if (
        doctor.consultationType !== 'both' &&
        doctor.consultationType !== consultationType
      ) {
        res.status(400).json({
          success: false,
          message: `This specialist only supports ${doctor.consultationType} consultations.`,
        });
        return;
      }

      const startDate = new Date(slotStart);
      if (Number.isNaN(startDate.getTime()) || startDate.getTime() <= Date.now()) {
        res.status(400).json({
          success: false,
          message: 'Selected slot must be a valid future time.',
        });
        return;
      }

      const availability = await DoctorAvailability.findOne({ doctorId: doctor._id }).lean();
      if (!availability) {
        res.status(400).json({
          success: false,
          message: 'This specialist has not configured available hours yet.',
        });
        return;
      }

      const zoned = utcToZonedParts(startDate, availability.timezone);
      const validSlots = generateDaySlots(availability, zoned.dateStr, new Set());
      const matchingSlot = validSlots.find(
        (s) => new Date(s.startTime).getTime() === startDate.getTime(),
      );

      if (!matchingSlot) {
        res.status(400).json({
          success: false,
          message: 'Requested time is not an available 30-minute consultation slot.',
        });
        return;
      }

      const slotEnd = new Date(startDate.getTime() + SLOT_DURATION_MS);

      // Pre-check existing active appointment
      const existing = await Appointment.findOne({
        doctorId: doctor._id,
        slotStart: startDate,
        status: { $in: ['pending', 'confirmed'] },
      }).lean();

      if (existing) {
        res.status(409).json({
          success: false,
          message: 'This consultation slot has already been booked.',
        });
        return;
      }

      const appointment = await Appointment.create({
        patientId: req.user!.id,
        patientName: req.user!.name,
        patientEmail: req.user!.email,
        doctorId: doctor._id,
        doctorUserId: doctor.userId,
        doctorName: doctor.fullName,
        departmentSlug: doctor.departmentSlug,
        slotStart: startDate,
        slotEnd,
        consultationType,
        consultationFee: doctor.consultationFee,
        symptoms,
        ...(contactPhone ? { contactPhone } : {}),
        ...(medicalHistory ? { medicalHistory } : {}),
        status: 'pending',
        paymentStatus: 'pending',
      });

      res.status(201).json({
        success: true,
        data: appointment,
      });
    } catch (error) {
      // Handle MongoDB unique partial index collision under concurrent requests
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: number }).code === 11000
      ) {
        res.status(409).json({
          success: false,
          message: 'This consultation slot was just booked by another patient.',
        });
        return;
      }
      next(error);
    }
  });

  // Patient: list own appointments
  router.get('/my', requireRole('patient'), async (req, res, next) => {
    try {
      const appointments = await Appointment.find({ patientId: req.user!.id })
        .sort({ slotStart: -1 })
        .lean();
      res.status(200).json({ success: true, data: appointments });
    } catch (error) {
      next(error);
    }
  });

  // Operator: list own appointment queue
  router.get('/operator/queue', requireRole('operator'), async (req, res, next) => {
    try {
      const appointments = await Appointment.find({ doctorUserId: req.user!.id })
        .sort({ slotStart: 1 })
        .lean();
      res.status(200).json({ success: true, data: appointments });
    } catch (error) {
      next(error);
    }
  });

  // Get single appointment (enforces ownership or admin)
  router.get('/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
        return;
      }

      const appointment = await Appointment.findById(id).lean();
      if (!appointment) {
        res.status(404).json({ success: false, message: 'Appointment not found.' });
        return;
      }

      const user = req.user!;
      const isOwner =
        (user.role === 'patient' && appointment.patientId === user.id) ||
        (user.role === 'operator' && appointment.doctorUserId === user.id);

      if (!isOwner && user.role !== 'admin') {
        res.status(403).json({
          success: false,
          message: 'You do not have permission to view this appointment.',
        });
        return;
      }

      res.status(200).json({ success: true, data: appointment });
    } catch (error) {
      next(error);
    }
  });

  // Patient: cancel own pending/confirmed appointment
  router.patch('/:id/cancel', requireRole('patient'), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!Types.ObjectId.isValid(id)) {
        res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
        return;
      }

      const appointment = await Appointment.findById(id);
      if (!appointment) {
        res.status(404).json({ success: false, message: 'Appointment not found.' });
        return;
      }

      if (appointment.patientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          message: 'You can only cancel your own appointments.',
        });
        return;
      }

      if (appointment.status !== 'pending' && appointment.status !== 'confirmed') {
        res.status(400).json({
          success: false,
          message: `Cannot cancel an appointment with status "${appointment.status}".`,
        });
        return;
      }

      appointment.status = 'cancelled';
      await appointment.save();
      await cancelPendingPaymentsForAppointment(
        appointment._id,
        'Appointment cancelled before payment completed.',
        stripeGateway,
      );

      res.status(200).json({ success: true, data: appointment });
    } catch (error) {
      next(error);
    }
  });

  // Operator or Admin: update appointment status with transition validation
  router.patch(
    '/:id/status',
    requireRole('operator', 'admin'),
    async (req, res, next) => {
      try {
        const id = String(req.params.id);
        if (!Types.ObjectId.isValid(id)) {
          res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
          return;
        }

        const parsed = updateAppointmentStatusSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            success: false,
            message: 'Invalid status update payload.',
            errors: parsed.error.flatten().fieldErrors,
          });
          return;
        }

        const appointment = await Appointment.findById(id);
        if (!appointment) {
          res.status(404).json({ success: false, message: 'Appointment not found.' });
          return;
        }

        if (
          req.user!.role === 'operator' &&
          appointment.doctorUserId !== req.user!.id
        ) {
          res.status(403).json({
            success: false,
            message: 'You can only manage appointments in your own queue.',
          });
          return;
        }

        const currentStatus = appointment.status as AppointmentStatus;
        const nextStatus = parsed.data.status;
        const allowed = ALLOWED_OPERATOR_TRANSITIONS[currentStatus];
        if (!allowed.includes(nextStatus)) {
          res.status(400).json({
            success: false,
            message: `Invalid status transition from "${appointment.status}" to "${nextStatus}".`,
          });
          return;
        }

        appointment.status = nextStatus;
        await appointment.save();
        if (nextStatus === 'cancelled' || nextStatus === 'rejected') {
          await cancelPendingPaymentsForAppointment(
            appointment._id,
            `Appointment ${nextStatus} before payment completed.`,
            stripeGateway,
          );
        }

        res.status(200).json({ success: true, data: appointment });
      } catch (error) {
        next(error);
      }
    },
  );

  // Operator: add or update consultation notes & prescription for own confirmed/completed appointment
  router.patch(
    '/:id/consultation',
    requireRole('operator'),
    async (req, res, next) => {
      try {
        const id = String(req.params.id);
        if (!Types.ObjectId.isValid(id)) {
          res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
          return;
        }

        const parsed = updateConsultationSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            success: false,
            message: 'Invalid consultation record payload.',
            errors: parsed.error.flatten().fieldErrors,
          });
          return;
        }

        const appointment = await Appointment.findById(id);
        if (!appointment) {
          res.status(404).json({ success: false, message: 'Appointment not found.' });
          return;
        }

        if (appointment.doctorUserId !== req.user!.id) {
          res.status(403).json({
            success: false,
            message: 'You can only update consultation records for your own appointments.',
          });
          return;
        }

        if (appointment.status !== 'confirmed' && appointment.status !== 'completed') {
          res.status(400).json({
            success: false,
            message: 'Consultation notes can only be added to confirmed or completed appointments.',
          });
          return;
        }

        appointment.consultationNotes = parsed.data.consultationNotes;
        if (parsed.data.prescription) {
          appointment.prescription = {
            medications: parsed.data.prescription.medications,
            instructions: parsed.data.prescription.instructions,
            issuedAt: new Date(),
          };
        }

        await appointment.save();
        res.status(200).json({ success: true, data: appointment });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

export function createAdminAppointmentRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('admin'));

  router.get('/', async (req, res, next) => {
    try {
      const parsed = adminAppointmentQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid appointment query parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const {
        patient,
        doctor,
        status,
        paymentStatus,
        from,
        to,
        sortBy,
        sortOrder,
        page,
        limit,
      } = parsed.data;

      const fromDate = from ? parseDateQueryBoundary(from, false) : undefined;
      const toDate = to ? parseDateQueryBoundary(to, true) : undefined;
      if (fromDate && toDate && fromDate > toDate) {
        res.status(400).json({
          success: false,
          message: 'The start date cannot be after the end date.',
        });
        return;
      }

      const filter: Record<string, unknown> = {};
      const andFilters: Record<string, unknown>[] = [];

      if (patient) {
        const regex = new RegExp(escapeRegex(patient), 'i');
        andFilters.push({
          $or: [{ patientName: regex }, { patientEmail: regex }, { patientId: regex }],
        });
      }

      if (doctor) {
        const regex = new RegExp(escapeRegex(doctor), 'i');
        const doctorMatch: Record<string, unknown>[] = [
          { doctorName: regex },
          { doctorUserId: regex },
        ];
        if (Types.ObjectId.isValid(doctor)) {
          doctorMatch.push({ doctorId: new Types.ObjectId(doctor) });
        }
        andFilters.push({ $or: doctorMatch });
      }

      if (status) {
        filter.status = status;
      }
      if (paymentStatus) {
        filter.paymentStatus = paymentStatus;
      }
      if (fromDate || toDate) {
        const slotRange: Record<string, Date> = {};
        if (fromDate) slotRange.$gte = fromDate;
        if (toDate) slotRange.$lte = toDate;
        filter.slotStart = slotRange;
      }
      if (andFilters.length > 0) {
        filter.$and = andFilters;
      }

      const direction = sortOrder === 'asc' ? 1 : -1;
      const sort: Record<string, 1 | -1> = {
        [sortBy]: direction,
        _id: direction,
      };

      const skip = (page - 1) * limit;
      const [appointments, total] = await Promise.all([
        Appointment.find(filter)
          .sort(sort)
          .skip(skip)
          .limit(limit)
          .lean(),
        Appointment.countDocuments(filter),
      ]);

      res.status(200).json({
        success: true,
        data: appointments,
        pagination: buildPaginationMetadata(page, limit, total),
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
