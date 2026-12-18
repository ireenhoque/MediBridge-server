import { Router, type RequestHandler } from 'express';
import { Department } from '../departments/department.model.js';
import { DoctorProfile } from '../doctors/doctor.model.js';
import { healthAssistantRequestSchema } from './ai.validation.js';
import {
  AiServiceError,
  MEDICAL_SAFETY_DISCLAIMER,
  type AiGateway,
} from './gemini.service.js';

export interface EmergencySignalResult {
  isEmergency: boolean;
  isSelfHarm: boolean;
}

interface EmergencyPattern {
  pattern: RegExp;
  isSelfHarm?: boolean;
  allowNegationCheck?: boolean;
}

// Heuristic keyword patterns for urgent/emergency escalation.
// This is NOT a medical diagnosis or exhaustive triage system; it only triggers
// conservative safety guidance when common red-flag phrases appear.
const EMERGENCY_PATTERNS: EmergencyPattern[] = [
  // Self-harm / suicide (explicitly includes "don't/do not want to live" without negation stripping)
  { pattern: /\b(?:don't|do not)\s+want\s+to\s+live\b/i, isSelfHarm: true, allowNegationCheck: false },
  { pattern: /\bsuicid(?:e|al)\b/i, isSelfHarm: true, allowNegationCheck: true },
  { pattern: /\bself[- ]?harm(?:ing)?\b/i, isSelfHarm: true, allowNegationCheck: true },
  { pattern: /\b(?:kill|hurt|harm)\s+myself\b/i, isSelfHarm: true, allowNegationCheck: true },
  { pattern: /\b(?:end|take)\s+my\s+(?:own\s+)?life\b/i, isSelfHarm: true, allowNegationCheck: true },
  { pattern: /\bwant\s+to\s+die\b/i, isSelfHarm: true, allowNegationCheck: true },

  // Breathing emergencies
  { pattern: /\b(?:difficulty|trouble)\s+breathing\b/i, allowNegationCheck: true },
  { pattern: /\bshortness\s+of\s+breath\b/i, allowNegationCheck: true },
  { pattern: /\b(?:can't|cannot|unable\s+to|struggling\s+to|hard\s+to)\s+breathe?\b/i, allowNegationCheck: false },
  { pattern: /\bgasping\s+for\s+air\b/i, allowNegationCheck: true },

  // Cardiac / chest
  { pattern: /\bchest\s+(?:pain|tightness|pressure)\b/i, allowNegationCheck: true },
  { pattern: /\bheart\s+attack\b/i, allowNegationCheck: true },
  { pattern: /\bcardiac\s+arrest\b/i, allowNegationCheck: true },

  // Neurological / consciousness
  { pattern: /\bseizures?\b/i, allowNegationCheck: true },
  { pattern: /\bconvulsions?\b/i, allowNegationCheck: true },
  { pattern: /\bunconscious\b/i, allowNegationCheck: true },
  { pattern: /\b(?:loss\s+of|lost)\s+consciousness\b/i, allowNegationCheck: true },
  { pattern: /\bunresponsive\b/i, allowNegationCheck: true },
  { pattern: /\bpassed\s+out\b/i, allowNegationCheck: true },
  { pattern: /\bstroke\b/i, allowNegationCheck: true },

  // Airway / anaphylaxis
  { pattern: /\bchoking\b/i, allowNegationCheck: true },
  { pattern: /\bsevere\s+allergic\s+reaction\b/i, allowNegationCheck: true },
  { pattern: /\banaphylaxis\b|\banaphylactic\b/i, allowNegationCheck: true },
  { pattern: /\b(?:throat|tongue|lips)\s+swelling\b/i, allowNegationCheck: true },

  // Bleeding / overdose / poisoning
  { pattern: /\b(?:severe|uncontrolled|heavy)\s+bleeding\b/i, allowNegationCheck: true },
  { pattern: /\b(?:coughing|vomiting)\s+up\s+blood\b|\bvomiting\s+blood\b/i, allowNegationCheck: true },
  { pattern: /\boverdos(?:e|ed|ing)\b/i, allowNegationCheck: true },
  { pattern: /\b(?:poisoning|poisoned|swallowed\s+poison)\b/i, allowNegationCheck: true },
];

const NEGATION_CUE_REGEX =
  /\b(?:no|not|never|without|denies|denied|deny|don't|do not|didn't|did not|doesn't|does not|haven't|have not|hasn't|has not|isn't|is not|aren't|are not|ruled out|free of)\b(?:\s+\w+){0,2}\s*$/i;

export function detectEmergencySignal(message: string): EmergencySignalResult {
  const normalized = message
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  // Exclude non-neurological uses like "heat stroke" or "sun stroke"
  const sanitized = normalized.replace(/\b(?:heat|sun)\s+stroke\b/gi, '');

  let isEmergency = false;
  let isSelfHarm = false;

  for (const entry of EMERGENCY_PATTERNS) {
    const flags = entry.pattern.flags.includes('g')
      ? entry.pattern.flags
      : `${entry.pattern.flags}g`;
    const regex = new RegExp(entry.pattern.source, flags);

    let match: RegExpExecArray | null;
    while ((match = regex.exec(sanitized)) !== null) {
      if (entry.allowNegationCheck) {
        const prefix = sanitized.slice(Math.max(0, match.index - 40), match.index);
        const clausePrefix = prefix.split(/[,.;!?]|\bbut\b|\bhowever\b/i).pop() ?? '';
        if (NEGATION_CUE_REGEX.test(clausePrefix)) {
          continue;
        }
      }

      isEmergency = true;
      if (entry.isSelfHarm) {
        isSelfHarm = true;
      }
    }
  }

  return { isEmergency, isSelfHarm };
}

function buildEmergencyPrefix(isSelfHarm: boolean): string {
  if (isSelfHarm) {
    return (
      'If you are having thoughts of self-harm or suicide, please know that support is available right now. ' +
      'Please reach out immediately to a trusted person near you, contact your local emergency services, or call/text a crisis helpline so you do not have to be alone. ' +
      'This automated message is not a medical evaluation.'
    );
  }

  return (
    'If you are experiencing urgent or potentially life-threatening symptoms, please seek immediate emergency medical care or call your local emergency number right away. ' +
    'This automated message is not a medical diagnosis.'
  );
}

function buildEmergencyFallbackReply(isSelfHarm: boolean): string {
  return (
    `${buildEmergencyPrefix(isSelfHarm)}\n\n` +
    'Full AI guidance is temporarily unavailable, so please do not wait for an automated response before seeking in-person emergency or crisis support.'
  );
}

export function pruneExpiredRateLimitEntries(
  requestLog: Map<string, number[]>,
  now: number,
  windowMs: number,
): number {
  let removed = 0;
  for (const [userId, timestamps] of requestLog.entries()) {
    const active = timestamps.filter((ts) => now - ts < windowMs);
    if (active.length === 0) {
      requestLog.delete(userId);
      removed += 1;
    } else if (active.length !== timestamps.length) {
      requestLog.set(userId, active);
    }
  }
  return removed;
}

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export function createAiRouter(
  aiGateway: AiGateway,
  requireAuth: RequestHandler,
  rateLimitConfig: RateLimitConfig = { windowMs: 60_000, maxRequests: 15 },
): Router {
  const router = Router();
  // In-memory, process-local rate-limit store. Resets on cold start and each
  // warm serverless instance keeps its own map, so this is a best-effort
  // per-instance limit rather than a global quota. For strict enforcement in
  // production, combine Vercel Firewall/WAF rate limiting with provider-side
  // Gemini quotas/billing alerts, or replace this map with a shared store later.
  const requestLog = new Map<string, number[]>();
  let lastCleanupAt = Date.now();

  router.post('/health-assistant', requireAuth, async (req, res) => {
    const userId = req.user!.id;
    const now = Date.now();

    if (now - lastCleanupAt >= rateLimitConfig.windowMs) {
      pruneExpiredRateLimitEntries(requestLog, now, rateLimitConfig.windowMs);
      lastCleanupAt = now;
    }

    const recent = (requestLog.get(userId) ?? []).filter(
      (ts) => now - ts < rateLimitConfig.windowMs,
    );

    if (recent.length >= rateLimitConfig.maxRequests) {
      res.status(429).json({
        success: false,
        message: 'Too many AI assistant requests. Please wait a moment before trying again.',
        disclaimer: MEDICAL_SAFETY_DISCLAIMER,
      });
      return;
    }

    const parsed = healthAssistantRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        message: 'Invalid health assistant request.',
        errors: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    recent.push(now);
    requestLog.set(userId, recent);

    // Detect potential emergency signals BEFORE calling Gemini so provider
    // failures, timeouts, or missing keys never suppress emergency guidance.
    const emergencySignal = detectEmergencySignal(parsed.data.message);

    try {
      const departments = await Department.find({ isActive: true })
        .select('slug name')
        .sort({ name: 1 })
        .lean();

      const guidance = await aiGateway.generateHealthGuidance({
        message: parsed.data.message,
        history: parsed.data.history,
        availableDepartments: departments.map((d) => ({
          slug: d.slug,
          name: d.name,
        })),
      });

      const urgency = emergencySignal.isEmergency ? 'emergency' : guidance.urgency;

      // Never append or rely on unverified Gemini prose when an emergency signal is detected.
      const reply = emergencySignal.isEmergency
        ? buildEmergencyPrefix(emergencySignal.isSelfHarm)
        : guidance.reply;

      const matchedDept = guidance.recommendedDepartmentSlug
        ? departments.find((d) => d.slug === guidance.recommendedDepartmentSlug) ?? null
        : null;

      const suggestedSpecialists = matchedDept
        ? await DoctorProfile.find({
            departmentSlug: matchedDept.slug,
            verificationStatus: 'verified',
            isActive: true,
          })
            .select('_id fullName specialty consultationFee location clinicName averageRating reviewCount')
            .sort({ averageRating: -1 })
            .limit(3)
            .lean()
        : [];

      res.status(200).json({
        success: true,
        data: {
          reply,
          urgency,
          disclaimer: MEDICAL_SAFETY_DISCLAIMER,
          recommendedDepartment: matchedDept
            ? { slug: matchedDept.slug, name: matchedDept.name }
            : null,
          suggestedSpecialists,
        },
      });
    } catch (err) {
      if (emergencySignal.isEmergency) {
        res.status(200).json({
          success: true,
          data: {
            reply: buildEmergencyFallbackReply(emergencySignal.isSelfHarm),
            urgency: 'emergency',
            disclaimer: MEDICAL_SAFETY_DISCLAIMER,
            recommendedDepartment: null,
            suggestedSpecialists: [],
          },
        });
        return;
      }

      if (err instanceof AiServiceError) {
        res.status(err.statusCode).json({
          success: false,
          message: err.message,
          disclaimer: MEDICAL_SAFETY_DISCLAIMER,
        });
        return;
      }
      res.status(502).json({
        success: false,
        message: 'AI Health Assistant is temporarily unavailable.',
        disclaimer: MEDICAL_SAFETY_DISCLAIMER,
      });
    }
  });

  return router;
}
