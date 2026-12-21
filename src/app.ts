import { toNodeHandler } from 'better-auth/node';
import cors from 'cors';
import express, { type Application } from 'express';
import type { Db } from 'mongodb';
import mongoose from 'mongoose';
import type { AuthInstance } from './config/auth.js';
import { env, isPaymentsEnabled } from './config/env.js';
import { createAuthGuards } from './middlewares/authMiddleware.js';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler.js';
import { createAiRouter } from './modules/ai/ai.routes.js';
import { createGeminiGateway, type AiGateway } from './modules/ai/gemini.service.js';
import { createAnalyticsRouter } from './modules/analytics/analytics.routes.js';
import {
  createAdminAppointmentRouter,
  createAppointmentRouter,
} from './modules/appointments/appointment.routes.js';
import { createAvailabilityRouter } from './modules/availability/availability.routes.js';
import {
  createAdminDepartmentRouter,
  createPublicDepartmentRouter,
} from './modules/departments/department.routes.js';
import {
  createAdminDoctorRouter,
  createDoctorRouter,
} from './modules/doctors/doctor.routes.js';
import {
  createAdminPaymentRouter,
  createPaymentRouter,
  createStripeWebhookHandler,
} from './modules/payments/payment.routes.js';
import { createStripeGateway, type StripeGateway } from './modules/payments/stripe.service.js';
import { createReviewRouter } from './modules/reviews/review.routes.js';
import { createSlotRouter } from './modules/slots/slot.routes.js';
import { createSupportRouter } from './modules/support/support.routes.js';
import { createUserRouter } from './modules/users/user.routes.js';
import { createImgbbGateway, type ImageUploadGateway } from './modules/users/imgbb.service.js';
import { createSavedSpecialistRouter } from './modules/wishlist/savedSpecialist.routes.js';

export interface AppDependencies {
  stripeGateway?: StripeGateway;
  aiGateway?: AiGateway;
  imageUploadGateway?: ImageUploadGateway;
}

export function createApp(
  auth: AuthInstance,
  db: Db,
  deps: AppDependencies = {},
): Application {
  const app = express();
  const stripeGateway = deps.stripeGateway ?? createStripeGateway();
  const aiGateway = deps.aiGateway ?? createGeminiGateway();
  const imageUploadGateway = deps.imageUploadGateway ?? createImgbbGateway();

  // 1. CORS — only the explicitly configured frontend origin is allowed.
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || origin === env.CLIENT_URL) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    }),
  );

  // 2. Stripe Webhook (raw body required BEFORE express.json)
  app.post(
    '/api/payments/webhook',
    express.raw({ type: 'application/json' }),
    (req, res, next) => {
      if (!isPaymentsEnabled) {
        res.status(503).json({ success: false, message: 'Payments are currently disabled.' });
        return;
      }
      next();
    },
    createStripeWebhookHandler(stripeGateway),
  );

  // 3. Better Auth Express 5 wildcard handler (must precede express.json)
  app.all('/api/auth/*splat', toNodeHandler(auth));

  // 4. Body parsers
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // 4. Application routes
  const { requireAuth, requireRole } = createAuthGuards(auth, db);

  app.get('/api/health', (_req, res) => {
    const databaseConnected = mongoose.connection.readyState === 1;
    res.status(databaseConnected ? 200 : 503).json({
      success: databaseConnected,
      service: 'medibridge-server',
      status: databaseConnected ? 'ok' : 'degraded',
      environment: env.NODE_ENV,
      checks: {
        database: databaseConnected ? 'connected' : 'disconnected',
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/users', createUserRouter(db, requireAuth, requireRole, imageUploadGateway));
  app.use('/api/departments', createPublicDepartmentRouter());
  app.use('/api/doctors', createDoctorRouter(requireAuth, requireRole));
  app.use('/api/availability', createAvailabilityRouter(requireAuth, requireRole));
  app.use('/api/slots', createSlotRouter(requireAuth, requireRole));
  app.use(
    '/api/appointments',
    createAppointmentRouter(requireAuth, requireRole, stripeGateway),
  );
  app.use('/api/payments', createPaymentRouter(stripeGateway, requireAuth, requireRole));
  app.use('/api/analytics', createAnalyticsRouter(requireAuth, requireRole, db));
  app.use('/api/reviews', createReviewRouter(requireAuth, requireRole));
  app.use('/api/saved-specialists', createSavedSpecialistRouter(requireAuth, requireRole));
  app.use('/api/support', createSupportRouter());
  app.use('/api/ai', createAiRouter(aiGateway, requireAuth));

  // Admin routes
  app.use('/api/admin/departments', createAdminDepartmentRouter(requireAuth, requireRole));
  app.use('/api/admin/doctors', createAdminDoctorRouter(db, requireAuth, requireRole));
  app.use('/api/admin/appointments', createAdminAppointmentRouter(requireAuth, requireRole));
  app.use('/api/admin/payments', createAdminPaymentRouter(requireAuth, requireRole));

  app.get('/api/admin/status', requireAuth, requireRole('admin'), (req, res) => {
    res.status(200).json({ success: true, data: { role: req.user!.role } });
  });

  app.get('/api/operator/status', requireAuth, requireRole('operator'), (req, res) => {
    res.status(200).json({ success: true, data: { role: req.user!.role } });
  });

  // 5. 404 handler
  app.use(notFoundHandler);

  // 6. Centralized error handler
  app.use(errorHandler);

  return app;
}
