import { z } from 'zod';

const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const breakSchema = z
  .object({
    startTime: z.string().regex(timeRegex, 'Use HH:MM 24-hour format.'),
    endTime: z.string().regex(timeRegex, 'Use HH:MM 24-hour format.'),
  })
  .refine((b) => timeToMinutes(b.startTime) < timeToMinutes(b.endTime), {
    message: 'Break startTime must be earlier than endTime.',
  });

const dayScheduleSchema = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    isWorking: z.boolean(),
    startTime: z.string().regex(timeRegex, 'Use HH:MM 24-hour format.'),
    endTime: z.string().regex(timeRegex, 'Use HH:MM 24-hour format.'),
    breaks: z.array(breakSchema).max(5).default([]),
  })
  .superRefine((day, ctx) => {
    if (!day.isWorking) return;

    const workStart = timeToMinutes(day.startTime);
    const workEnd = timeToMinutes(day.endTime);

    if (workStart >= workEnd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Working startTime must be earlier than endTime.',
      });
      return;
    }

    if (workEnd - workStart < 30) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Working hours must be at least 30 minutes.',
      });
    }

    const sorted = [...day.breaks].sort(
      (a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
    );

    for (let i = 0; i < sorted.length; i++) {
      const brk = sorted[i];
      const bStart = timeToMinutes(brk.startTime);
      const bEnd = timeToMinutes(brk.endTime);

      if (bStart < workStart || bEnd > workEnd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Breaks must fall within daily working hours.',
        });
      }

      if (i > 0 && bStart < timeToMinutes(sorted[i - 1].endTime)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Breaks must not overlap.',
        });
      }
    }
  });

export const upsertAvailabilitySchema = z.object({
  timezone: z.string().trim().refine(isValidTimezone, 'Invalid IANA timezone.'),
  weeklySchedule: z
    .array(dayScheduleSchema)
    .min(1)
    .max(7)
    .refine((days) => new Set(days.map((d) => d.dayOfWeek)).size === days.length, {
      message: 'Duplicate dayOfWeek entries are not allowed.',
    }),
  unavailableDates: z
    .array(z.string().regex(dateRegex, 'Dates must use YYYY-MM-DD format.'))
    .max(90)
    .default([]),
});
