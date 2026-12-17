import { Router, type RequestHandler } from 'express';
import { Appointment } from '../appointments/appointment.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { Payment } from '../payments/payment.model.js';

export function createAnalyticsRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
): Router {
  const router = Router();

  // Challenge 1: MongoDB Aggregation Pipeline ($match, $group, $project)
  router.get('/operator', requireAuth, requireRole('operator'), async (req, res, next) => {
    try {
      const doctor = await DoctorProfile.findOne({ userId: req.user!.id }).lean();
      if (!doctor) {
        res.status(404).json({
          success: false,
          message: 'Doctor profile not found. Complete your profile to view analytics.',
        });
        return;
      }

      const [revenueAgg, monthlyAgg, ratingAgg] = await Promise.all([
        Payment.aggregate<{ totalRevenue: number; paidPayments: number }>([
          {
            $match: {
              doctorId: doctor._id,
              status: 'paid',
            },
          },
          {
            $group: {
              _id: null,
              totalRevenue: { $sum: '$amount' },
              paidPayments: { $sum: 1 },
            },
          },
          {
            $project: {
              _id: 0,
              totalRevenue: 1,
              paidPayments: 1,
            },
          },
        ]),

        Appointment.aggregate<{
          month: string;
          totalAppointments: number;
          completedAppointments: number;
          cancelledAppointments: number;
        }>([
          {
            $match: {
              doctorId: doctor._id,
            },
          },
          {
            $group: {
              _id: {
                year: { $year: '$slotStart' },
                month: { $month: '$slotStart' },
              },
              totalAppointments: { $sum: 1 },
              completedAppointments: {
                $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] },
              },
              cancelledAppointments: {
                $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] },
              },
            },
          },
          {
            $sort: {
              '_id.year': 1,
              '_id.month': 1,
            },
          },
          {
            $project: {
              _id: 0,
              month: {
                $concat: [
                  { $toString: '$_id.year' },
                  '-',
                  {
                    $cond: [
                      { $lt: ['$_id.month', 10] },
                      { $concat: ['0', { $toString: '$_id.month' }] },
                      { $toString: '$_id.month' },
                    ],
                  },
                ],
              },
              totalAppointments: 1,
              completedAppointments: 1,
              cancelledAppointments: 1,
            },
          },
        ]),

        DoctorProfile.aggregate<{ averageRating: number; reviewCount: number }>([
          {
            $match: {
              _id: doctor._id,
            },
          },
          {
            $group: {
              _id: '$_id',
              averageRating: { $avg: '$averageRating' },
              reviewCount: { $sum: '$reviewCount' },
            },
          },
          {
            $project: {
              _id: 0,
              averageRating: { $round: ['$averageRating', 2] },
              reviewCount: 1,
            },
          },
        ]),
      ]);

      const revenueStats = revenueAgg[0] ?? { totalRevenue: 0, paidPayments: 0 };
      const ratingStats = ratingAgg[0] ?? { averageRating: 0, reviewCount: 0 };

      res.status(200).json({
        success: true,
        data: {
          doctorId: String(doctor._id),
          totalRevenue: revenueStats.totalRevenue,
          paidPayments: revenueStats.paidPayments,
          averageRating: ratingStats.averageRating,
          reviewCount: ratingStats.reviewCount,
          monthlyAppointments: monthlyAgg,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
