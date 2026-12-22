import { Router, type RequestHandler } from 'express';
import type { Db } from 'mongodb';
import { Appointment } from '../appointments/appointment.model.js';
import { Department } from '../departments/department.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { Payment } from '../payments/payment.model.js';
import { Review } from '../reviews/review.model.js';

const DHAKA_TIMEZONE = 'Asia/Dhaka';

interface MonthlyRevenueMetric {
  month: string;
  revenue: number;
  paidPayments: number;
}

function getDhakaMonthKey(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DHAKA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  return `${year}-${month}`;
}

export function createAnalyticsRouter(
  requireAuth: RequestHandler,
  requireRole: (...roles: ('patient' | 'operator' | 'admin')[]) => RequestHandler,
  db: Db,
): Router {
  const router = Router();

  // Public database-backed platform metrics for homepage display
  router.get('/public', async (_req, res, next) => {
    try {
      const [verifiedSpecialists, activeDepartments, completedConsultations, totalReviews] =
        await Promise.all([
          DoctorProfile.countDocuments({
            verificationStatus: 'verified',
            isActive: true,
            isAccountSuspended: { $ne: true },
          }),
          Department.countDocuments({ isActive: true }),
          Appointment.countDocuments({ status: 'completed' }),
          Review.countDocuments({}),
        ]);

      res.status(200).json({
        success: true,
        data: {
          verifiedSpecialists,
          activeDepartments,
          completedConsultations,
          totalReviews,
        },
      });
    } catch (error) {
      next(error);
    }
  });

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

      const [monthlyRevenueAgg, monthlyAgg, ratingAgg] = await Promise.all([
        Payment.aggregate<MonthlyRevenueMetric>([
          {
            $match: {
              doctorId: doctor._id,
              status: 'paid',
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y-%m',
                  date: { $ifNull: ['$paidAt', '$createdAt'] },
                  timezone: DHAKA_TIMEZONE,
                },
              },
              revenue: { $sum: '$amount' },
              paidPayments: { $sum: 1 },
            },
          },
          {
            $sort: {
              _id: 1,
            },
          },
          {
            $project: {
              _id: 0,
              month: '$_id',
              revenue: 1,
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
                $dateToString: {
                  format: '%Y-%m',
                  date: '$slotStart',
                  timezone: DHAKA_TIMEZONE,
                },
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
              _id: 1,
            },
          },
          {
            $project: {
              _id: 0,
              month: '$_id',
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

      const totalRevenue = monthlyRevenueAgg.reduce((sum, item) => sum + item.revenue, 0);
      const paidPayments = monthlyRevenueAgg.reduce((sum, item) => sum + item.paidPayments, 0);
      const ratingStats = ratingAgg[0] ?? { averageRating: 0, reviewCount: 0 };

      res.status(200).json({
        success: true,
        data: {
          doctorId: String(doctor._id),
          totalRevenue,
          paidPayments,
          averageRating: ratingStats.averageRating,
          reviewCount: ratingStats.reviewCount,
          monthlyAppointments: monthlyAgg,
          monthlyRevenue: monthlyRevenueAgg,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/admin', requireAuth, requireRole('admin'), async (_req, res, next) => {
    try {
      const currentMonth = getDhakaMonthKey();

      const [monthlyRevenueAgg, appointmentAgg, doctorAgg, patientCount] = await Promise.all([
        Payment.aggregate<MonthlyRevenueMetric>([
          {
            $match: {
              status: 'paid',
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y-%m',
                  date: { $ifNull: ['$paidAt', '$createdAt'] },
                  timezone: DHAKA_TIMEZONE,
                },
              },
              revenue: { $sum: '$amount' },
              paidPayments: { $sum: 1 },
            },
          },
          {
            $sort: {
              _id: 1,
            },
          },
          {
            $project: {
              _id: 0,
              month: '$_id',
              revenue: 1,
              paidPayments: 1,
            },
          },
        ]),

        Appointment.aggregate<{
          total: number;
          pending: number;
          confirmed: number;
          completed: number;
          cancelled: number;
          rejected: number;
        }>([
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              pending: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
              confirmed: { $sum: { $cond: [{ $eq: ['$status', 'confirmed'] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
              cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
              rejected: { $sum: { $cond: [{ $eq: ['$status', 'rejected'] }, 1, 0] } },
            },
          },
          {
            $project: {
              _id: 0,
              total: 1,
              pending: 1,
              confirmed: 1,
              completed: 1,
              cancelled: 1,
              rejected: 1,
            },
          },
        ]),

        DoctorProfile.aggregate<{
          total: number;
          verified: number;
          pending: number;
          rejected: number;
        }>([
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              verified: {
                $sum: { $cond: [{ $eq: ['$verificationStatus', 'verified'] }, 1, 0] },
              },
              pending: {
                $sum: { $cond: [{ $eq: ['$verificationStatus', 'pending'] }, 1, 0] },
              },
              rejected: {
                $sum: { $cond: [{ $eq: ['$verificationStatus', 'rejected'] }, 1, 0] },
              },
            },
          },
          {
            $project: {
              _id: 0,
              total: 1,
              verified: 1,
              pending: 1,
              rejected: 1,
            },
          },
        ]),

        db.collection('user').countDocuments({ role: 'patient' }),
      ]);

      const monthlyRevenue = monthlyRevenueAgg;
      const totalCollected = monthlyRevenue.reduce((sum, item) => sum + item.revenue, 0);
      const successfulPayments = monthlyRevenue.reduce(
        (sum, item) => sum + item.paidPayments,
        0,
      );
      const currentMonthCollected =
        monthlyRevenue.find((item) => item.month === currentMonth)?.revenue ?? 0;

      const appointments = appointmentAgg[0] ?? {
        total: 0,
        pending: 0,
        confirmed: 0,
        completed: 0,
        cancelled: 0,
        rejected: 0,
      };

      const doctors = doctorAgg[0] ?? {
        total: 0,
        verified: 0,
        pending: 0,
        rejected: 0,
      };

      res.status(200).json({
        success: true,
        data: {
          financial: {
            totalCollected,
            successfulPayments,
            currentMonth,
            currentMonthCollected,
            monthlyRevenue,
          },
          appointments,
          doctors,
          patients: {
            total: patientCount,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
