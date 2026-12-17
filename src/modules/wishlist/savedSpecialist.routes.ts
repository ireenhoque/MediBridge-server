import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { SavedSpecialist } from './savedSpecialist.model.js';

const SAFE_DOCTOR_FIELDS =
  '_id fullName profileImage departmentSlug specialty qualifications experienceYears registrationNumber consultationFee location clinicName bio languages consultationType verificationStatus isActive averageRating reviewCount';

export function createSavedSpecialistRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();
  router.use(requireAuth, requireRole('patient'));

  // Get authenticated patient's saved specialists (verified & active)
  router.get('/', async (req, res, next) => {
    try {
      const saved = await SavedSpecialist.find({ patientId: req.user!.id })
        .sort({ createdAt: -1 })
        .populate({
          path: 'doctorId',
          match: { verificationStatus: 'verified', isActive: true },
          select: SAFE_DOCTOR_FIELDS,
        })
        .lean();

      const doctors = saved
        .map((entry) => entry.doctorId)
        .filter((doc): doc is NonNullable<typeof doc> => Boolean(doc));

      res.status(200).json({
        success: true,
        data: doctors,
      });
    } catch (error) {
      next(error);
    }
  });

  // Save a verified, active specialist to patient's wishlist
  router.post('/:doctorId', async (req, res, next) => {
    try {
      const doctorId = String(req.params.doctorId);
      if (!Types.ObjectId.isValid(doctorId)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const doctor = await DoctorProfile.findOne({
        _id: doctorId,
        verificationStatus: 'verified',
        isActive: true,
      })
        .select(SAFE_DOCTOR_FIELDS)
        .lean();

      if (!doctor) {
        res.status(404).json({
          success: false,
          message: 'Verified active specialist not found.',
        });
        return;
      }

      try {
        await SavedSpecialist.create({
          patientId: req.user!.id,
          doctorId: doctor._id,
        });
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: number }).code === 11000
        ) {
          res.status(409).json({
            success: false,
            message: 'Specialist is already in your saved list.',
          });
          return;
        }
        throw err;
      }

      res.status(201).json({
        success: true,
        data: doctor,
      });
    } catch (error) {
      next(error);
    }
  });

  // Remove a specialist from patient's wishlist
  router.delete('/:doctorId', async (req, res, next) => {
    try {
      const doctorId = String(req.params.doctorId);
      if (!Types.ObjectId.isValid(doctorId)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const deleted = await SavedSpecialist.findOneAndDelete({
        patientId: req.user!.id,
        doctorId: new Types.ObjectId(doctorId),
      }).lean();

      if (!deleted) {
        res.status(404).json({
          success: false,
          message: 'Specialist was not found in your saved list.',
        });
        return;
      }

      res.status(200).json({
        success: true,
        data: { doctorId },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
