import type { IDoctorAvailability } from '../availability/availability.model.js';
import { timeToMinutes } from '../availability/availability.validation.js';

export const SLOT_DURATION_MINUTES = 30;
export const SLOT_DURATION_MS = SLOT_DURATION_MINUTES * 60 * 1000;

export interface GeneratedSlot {
  startTime: string; // ISO UTC
  endTime: string; // ISO UTC
  label: string; // HH:MM - HH:MM in doctor timezone
}

/**
 * Computes the UTC offset in milliseconds for an IANA timezone at a given UTC instant.
 */
function getTimezoneOffsetMs(utcDate: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(utcDate);
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }

  const hour = map.hour === 24 ? 0 : map.hour;
  const tzAsUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
  return tzAsUtc - utcDate.getTime();
}

/**
 * Converts a local date (YYYY-MM-DD) + minutes from midnight in `timeZone` to a UTC Date.
 */
export function zonedDateMinutesToUtc(
  dateStr: string,
  minutesFromMidnight: number,
  timeZone: string,
): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  const hours = Math.floor(minutesFromMidnight / 60);
  const mins = minutesFromMidnight % 60;
  const approxUtc = new Date(Date.UTC(year, month - 1, day, hours, mins, 0, 0));
  const offset1 = getTimezoneOffsetMs(approxUtc, timeZone);
  const adjusted = new Date(approxUtc.getTime() - offset1);
  const offset2 = getTimezoneOffsetMs(adjusted, timeZone);
  if (offset2 !== offset1) {
    return new Date(approxUtc.getTime() - offset2);
  }
  return adjusted;
}

/**
 * Returns YYYY-MM-DD and dayOfWeek (0-6) and minutesFromMidnight for a UTC Date in `timeZone`.
 */
export function utcToZonedParts(
  utcDate: Date,
  timeZone: string,
): { dateStr: string; dayOfWeek: number; minutesFromMidnight: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(utcDate);
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const minute = Number(map.minute);

  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    dayOfWeek: weekdayMap[map.weekday] ?? 0,
    minutesFromMidnight: hour * 60 + minute,
  };
}

function formatMinutes(totalMinutes: number): string {
  const h = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const m = String(totalMinutes % 60).padStart(2, '0');
  return `${h}:${m}`;
}

export function generateDaySlots(
  availability: Pick<IDoctorAvailability, 'timezone' | 'weeklySchedule' | 'unavailableDates'>,
  dateStr: string,
  bookedStartMsSet: Set<number>,
  now: Date = new Date(),
): GeneratedSlot[] {
  if (availability.unavailableDates.includes(dateStr)) {
    return [];
  }

  const [year, month, day] = dateStr.split('-').map(Number);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dayConfig = availability.weeklySchedule.find((d) => d.dayOfWeek === dayOfWeek);

  if (!dayConfig || !dayConfig.isWorking) {
    return [];
  }

  const workStart = timeToMinutes(dayConfig.startTime);
  const workEnd = timeToMinutes(dayConfig.endTime);
  const slots: GeneratedSlot[] = [];
  const seenStartMs = new Set<number>();

  for (let m = workStart; m + SLOT_DURATION_MINUTES <= workEnd; m += SLOT_DURATION_MINUTES) {
    const slotEndMin = m + SLOT_DURATION_MINUTES;

    const overlapsBreak = dayConfig.breaks.some((brk) => {
      const bStart = timeToMinutes(brk.startTime);
      const bEnd = timeToMinutes(brk.endTime);
      return m < bEnd && slotEndMin > bStart;
    });

    if (overlapsBreak) continue;

    const utcStart = zonedDateMinutesToUtc(dateStr, m, availability.timezone);
    const utcEnd = new Date(utcStart.getTime() + SLOT_DURATION_MS);
    const startMs = utcStart.getTime();

    if (startMs <= now.getTime()) continue;
    if (bookedStartMsSet.has(startMs)) continue;
    if (seenStartMs.has(startMs)) continue;

    seenStartMs.add(startMs);
    slots.push({
      startTime: utcStart.toISOString(),
      endTime: utcEnd.toISOString(),
      label: `${formatMinutes(m)} - ${formatMinutes(slotEndMin)}`,
    });
  }

  return slots;
}
