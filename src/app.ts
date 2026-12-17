import { toNodeHandler } from 'better-auth/node';
import cors from 'cors';
import express, { type Application } from 'express';
import type { Db } from 'mongodb';
import type { AuthInstance } from './config/auth.js';
import { env } from './config/env.js';
import { createAuthGuards } from './middlewares/authMiddleware.js';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler.js';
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
import { createSlotRouter } from './modules/slots/slot.routes.js';
import { createUserRouter } from './modules/users/user.routes.js';

export function createApp(auth: AuthInstance, db: Db): Application {
  const app = express();

  // 1. CORS
  app.use(
    cors({
      origin: env.CLIENT_URL,
      credentials: true,
    }),
  );

  // 2. Better Auth Express 5 wildcard handler (must precede express.json)
  app.all('/api/auth/*splat', toNodeHandler(auth));

  // 3. Body parsers
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // 4. Application routes
  const { requireAuth, requireRole } = createAuthGuards(auth, db);

  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      success: true,
      service: 'medibridge-server',
      environment: env.NODE_ENV,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/users', createUserRouter(db, requireAuth, requireRole));
  app.use('/api/departments', createPublicDepartmentRouter());
  app.use('/api/doctors', createDoctorRouter(requireAuth, requireRole));
  app.use('/api/availability', createAvailabilityRouter(requireAuth, requireRole));
  app.use('/api/slots', createSlotRouter(requireAuth, requireRole));
  app.use('/api/appointments', createAppointmentRouter(requireAuth, requireRole));

  // Admin routes
  app.use('/api/admin/departments', createAdminDepartmentRouter(requireAuth, requireRole));
  app.use('/api/admin/doctors', createAdminDoctorRouter(db, requireAuth, requireRole));
  app.use('/api/admin/appointments', createAdminAppointmentRouter(requireAuth, requireRole));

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
