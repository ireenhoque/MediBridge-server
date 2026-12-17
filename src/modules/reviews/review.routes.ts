import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { Review } from './review.model.js';
import { createReviewSchema, doctorReviewsQuerySchema } from './review.validation.js';

export async function syncDoctorRatingAggregate(doctorId: Types.ObjectId): Promise<{
  averageRating: number;
  reviewCount: number;
}> {
  const agg = await Review.aggregate<{ averageRating: number; reviewCount: number }>([
    { $match: { doctorId } },
    {
      $group: {
        _id: '$doctorId',
        averageRating: { $avg: '$rating' },
        reviewCount: { $sum: 1 },
      },
    },
    {
      $project: {
        _id: 0,
        averageRating: { $round: ['$averageRating', 2] },
        reviewCount: 1,
      },
    },
  ]);

  const stats = agg[0] ?? { averageRating: 0, reviewCount: 0 };

  // Monotonic guard prevents stale concurrent updates with lower reviewCount from overwriting newer totals
  await DoctorProfile.updateOne(
    { _id: doctorId, reviewCount: { $lte: stats.reviewCount } },
    {
      $set: {
        averageRating: stats.averageRating,
        reviewCount: stats.reviewCount,
      },
    },
  );

  return stats;
}

export function createReviewRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();

  // Patient: submit a review for own completed appointment
  router.post('/', requireAuth, requireRole('patient'), async (req, res, next) => {
    try {
      const parsed = createReviewSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid review payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const { appointmentId, rating, comment } = parsed.data;
      if (!Types.ObjectId.isValid(appointmentId)) {
        res.status(400).json({ success: false, message: 'Invalid appointment ID.' });
        return;
      }

      const appointment = await Appointment.findById(appointmentId).lean();
      if (!appointment) {
        res.status(404).json({ success: false, message: 'Appointment not found.' });
        return;
      }

      if (appointment.patientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          message: 'You can only review your own appointments.',
        });
        return;
      }

      if (appointment.status !== 'completed') {
        res.status(400).json({
          success: false,
          message: 'Only completed appointments can be reviewed.',
        });
        return;
      }

      let review;
      try {
        review = await Review.create({
          patientId: req.user!.id,
          patientName: req.user!.name,
          doctorId: appointment.doctorId,
          appointmentId: appointment._id,
          rating,
          comment,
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
            message: 'You have already submitted a review for this appointment.',
          });
          return;
        }
        throw err;
      }

      let stats: { averageRating: number; reviewCount: number };
      try {
        stats = await syncDoctorRatingAggregate(appointment.doctorId);
      } catch {
        // Retry once if transient aggregation/update failure occurs after review insert
        stats = await syncDoctorRatingAggregate(appointment.doctorId);
      }

      res.status(201).json({
        success: true,
        data: {
          review: {
            _id: String(review._id),
            appointmentId: String(review.appointmentId),
            doctorId: String(review.doctorId),
            patientName: review.patientName,
            rating: review.rating,
            comment: review.comment,
            createdAt: review.createdAt,
          },
          doctorStats: stats,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // Patient: list own submitted reviews
  router.get('/my', requireAuth, requireRole('patient'), async (req, res, next) => {
    try {
      const reviews = await Review.find({ patientId: req.user!.id })
        .select('_id appointmentId doctorId patientName rating comment createdAt')
        .sort({ createdAt: -1 })
        .lean();

      res.status(200).json({
        success: true,
        data: reviews,
      });
    } catch (error) {
      next(error);
    }
  });

  // Public: paginated reviews for a verified, active doctor (safe fields only)
  router.get('/doctor/:doctorId', async (req, res, next) => {
    try {
      const doctorId = String(req.params.doctorId);
      if (!Types.ObjectId.isValid(doctorId)) {
        res.status(400).json({ success: false, message: 'Invalid doctor ID.' });
        return;
      }

      const parsed = doctorReviewsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid pagination parameters.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      const doctor = await DoctorProfile.findOne({
        _id: doctorId,
        verificationStatus: 'verified',
        isActive: true,
      })
        .select('_id averageRating reviewCount')
        .lean();

      if (!doctor) {
        res.status(404).json({ success: false, message: 'Verified doctor not found.' });
        return;
      }

      const { page, limit } = parsed.data;
      const skip = (page - 1) * limit;

      const [items, total] = await Promise.all([
        Review.find({ doctorId: doctor._id })
          .select('_id patientName rating comment createdAt')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Review.countDocuments({ doctorId: doctor._id }),
      ]);

      res.status(200).json({
        success: true,
        data: {
          averageRating: doctor.averageRating,
          reviewCount: doctor.reviewCount,
          items,
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
