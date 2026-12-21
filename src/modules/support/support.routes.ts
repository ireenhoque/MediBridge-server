import { Router } from 'express';
import {
  getClientIp,
  pruneExpiredRateLimitEntries,
  type RateLimitConfig,
} from '../../utils/rateLimit.js';
import { SupportTicket } from './supportTicket.model.js';
import { createSupportTicketSchema } from './support.validation.js';

export function createSupportRouter(
  rateLimitConfig: RateLimitConfig = { windowMs: 15 * 60_000, maxRequests: 10 },
): Router {
  const router = Router();
  const requestLog = new Map<string, number[]>();
  let lastCleanupAt = Date.now();

  router.post('/tickets', async (req, res, next) => {
    try {
      const clientKey = getClientIp(req);
      const now = Date.now();

      if (now - lastCleanupAt >= rateLimitConfig.windowMs) {
        pruneExpiredRateLimitEntries(requestLog, now, rateLimitConfig.windowMs);
        lastCleanupAt = now;
      }

      const recent = (requestLog.get(clientKey) ?? []).filter(
        (ts) => now - ts < rateLimitConfig.windowMs,
      );

      if (recent.length >= rateLimitConfig.maxRequests) {
        res.status(429).json({
          success: false,
          message:
            'Too many support ticket submissions. Please wait a few minutes before trying again.',
        });
        return;
      }

      const parsed = createSupportTicketSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid support ticket payload.',
          errors: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      recent.push(now);
      requestLog.set(clientKey, recent);

      const ticket = await SupportTicket.create({
        name: parsed.data.name,
        email: parsed.data.email,
        subject: parsed.data.subject,
        message: parsed.data.message,
      });

      res.status(201).json({
        success: true,
        message: 'Support ticket submitted successfully.',
        data: {
          ticketId: String(ticket._id),
          name: ticket.name,
          email: ticket.email,
          subject: ticket.subject,
          status: ticket.status,
          createdAt: ticket.createdAt,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
