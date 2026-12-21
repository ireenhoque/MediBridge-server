import type { Request } from 'express';

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export function pruneExpiredRateLimitEntries(
  requestLog: Map<string, number[]>,
  now: number,
  windowMs: number,
): number {
  let removed = 0;
  for (const [key, timestamps] of requestLog.entries()) {
    const active = timestamps.filter((ts) => now - ts < windowMs);
    if (active.length === 0) {
      requestLog.delete(key);
      removed += 1;
    } else if (active.length !== timestamps.length) {
      requestLog.set(key, active);
    }
  }
  return removed;
}

function firstHeaderIp(headerValue: string | string[] | undefined): string | null {
  if (!headerValue) return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const first = raw.split(',')[0]?.trim();
  return first || null;
}

/**
 * Extracts the client IP safely without blindly enabling Express `trust proxy: true`.
 * On Vercel (`VERCEL === '1'`), the edge sets/overwrites `x-real-ip` and `x-vercel-forwarded-for`.
 * Outside Vercel, forwarded headers are ignored so clients cannot spoof `X-Forwarded-For`
 * to bypass rate limits.
 */
export function getClientIp(req: Request): string {
  if (process.env.VERCEL === '1') {
    const vercelIp =
      firstHeaderIp(req.headers['x-real-ip']) ??
      firstHeaderIp(req.headers['x-vercel-forwarded-for']);
    if (vercelIp) {
      return vercelIp;
    }
  }

  return req.ip || req.socket.remoteAddress || 'unknown';
}
