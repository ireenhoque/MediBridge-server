import { GoogleGenAI } from '@google/genai';
import { env, isGeminiConfigured } from '../../config/env.js';

export const MEDICAL_SAFETY_DISCLAIMER =
  'MediBridge AI provides general health education and department guidance only. It is an AI assistant, not a doctor, and does not provide medical diagnoses, prescriptions, or treatment plans. For persistent, worsening, or urgent symptoms, consult a qualified healthcare professional or seek emergency care immediately.';

const SYSTEM_INSTRUCTION = `You are the MediBridge AI Health Assistant, a supportive health-education and triage-guidance assistant.
Strict safety rules:
1. Clearly communicate that you are an AI assistant, not a licensed physician.
2. NEVER diagnose a disease, condition, or illness.
3. NEVER prescribe medications or recommend changing prescribed medication doses.
4. Provide general, evidence-based health education and wellness information only, without presenting uncertain information as fact or giving false reassurance.
5. Encourage professional medical evaluation for persistent, worsening, or concerning symptoms.
6. For potentially life-threatening symptoms (e.g. chest pain, shortness of breath, sudden weakness/numbness, severe bleeding, suicidal thoughts), immediately advise calling emergency services or visiting the nearest emergency room.
7. Do not ask for personally identifying information (name, ID, phone, address).
8. When relevant, suggest one appropriate medical department from the provided list so the user can browse verified specialists on MediBridge.

Respond ONLY with valid JSON matching this schema:
{
  "reply": "string (clear, empathetic, safe educational guidance)",
  "recommendedDepartmentSlug": "string or null (exact slug from available departments if applicable, else null)",
  "urgency": "routine | prompt_evaluation | emergency"
}`;

export interface AiChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiAssistantOutput {
  reply: string;
  recommendedDepartmentSlug: string | null;
  urgency: 'routine' | 'prompt_evaluation' | 'emergency';
}

export interface AiGateway {
  generateHealthGuidance(input: {
    message: string;
    history: AiChatTurn[];
    availableDepartments: Array<{ slug: string; name: string }>;
  }): Promise<AiAssistantOutput>;
}

export class AiServiceError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'AiServiceError';
  }
}

export function parseAiJsonResponse(rawText: string): AiAssistantOutput {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned) as Partial<AiAssistantOutput>;
    const reply =
      typeof parsed.reply === 'string' && parsed.reply.trim().length > 0
        ? parsed.reply.trim()
        : 'I can share general health information, though I cannot diagnose conditions. Please consider consulting a qualified healthcare professional for personalized evaluation.';

    const recommendedDepartmentSlug =
      typeof parsed.recommendedDepartmentSlug === 'string' &&
      parsed.recommendedDepartmentSlug.trim().length > 0
        ? parsed.recommendedDepartmentSlug.trim().toLowerCase()
        : null;

    const urgency =
      parsed.urgency === 'emergency' ||
      parsed.urgency === 'prompt_evaluation' ||
      parsed.urgency === 'routine'
        ? parsed.urgency
        : 'routine';

    return { reply, recommendedDepartmentSlug, urgency };
  } catch {
    return {
      reply:
        rawText.trim() ||
        'I can share general health information, though I cannot diagnose conditions. Please consult a qualified healthcare professional.',
      recommendedDepartmentSlug: null,
      urgency: 'routine',
    };
  }
}

export const DEFAULT_GEMINI_TIMEOUT_MS = 15_000;

export interface GeminiGatewayOptions {
  timeoutMs?: number;
  client?: GoogleGenAI;
}

export function createGeminiGateway(options: GeminiGatewayOptions = {}): AiGateway {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  let client: GoogleGenAI | null = options.client ?? null;

  const getClient = (): GoogleGenAI => {
    if (client) {
      return client;
    }
    if (!isGeminiConfigured || !env.GEMINI_API_KEY) {
      throw new AiServiceError(
        'AI Health Assistant is currently unavailable because Gemini API is not configured.',
        503,
      );
    }
    client = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
    return client;
  };

  return {
    async generateHealthGuidance({ message, history, availableDepartments }) {
      const ai = getClient();

      const deptSummary =
        availableDepartments.length > 0
          ? availableDepartments.map((d) => `${d.slug} (${d.name})`).join(', ')
          : 'general-medicine (General Medicine)';

      const contents = [
        ...history.slice(-10).map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.content }],
        })),
        {
          role: 'user',
          parts: [
            {
              text: `Available MediBridge departments: ${deptSummary}\n\nUser question: ${message}`,
            },
          ],
        },
      ];

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => {
        controller.abort();
      }, timeoutMs);

      try {
        // @google/genai supports client-side abortSignal cancellation and httpOptions.timeout.
        // Note: AbortSignal cancels the HTTP wait client-side; upstream model execution may still incur usage.
        const response = await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          contents,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            temperature: 0.3,
            maxOutputTokens: 600,
            abortSignal: controller.signal,
            httpOptions: { timeout: timeoutMs },
          },
        });

        const text = response.text ?? '';
        if (!text.trim()) {
          throw new AiServiceError('AI service returned an empty response.', 502);
        }

        return parseAiJsonResponse(text);
      } catch (err) {
        if (err instanceof AiServiceError) {
          throw err;
        }

        const isAbort =
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError');
        const rawStatus =
          err && typeof err === 'object' && 'status' in err
            ? Number((err as { status?: number }).status)
            : err && typeof err === 'object' && 'statusCode' in err
              ? Number((err as { statusCode?: number }).statusCode)
              : NaN;
        const status = Number.isFinite(rawStatus) ? rawStatus : undefined;
        const errorName = err instanceof Error ? err.name : 'UnknownError';
        const rawCode =
          err && typeof err === 'object' && 'cause' in err &&
          (err as { cause?: { code?: unknown } }).cause?.code !== undefined
            ? (err as { cause?: { code?: unknown } }).cause?.code
            : err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
        const errorCode =
          typeof rawCode === 'string' || typeof rawCode === 'number'
            ? String(rawCode).slice(0, 40)
            : undefined;
        const errMessage = err instanceof Error ? err.message.toLowerCase() : '';

        const logDiagnostic = (category: string) => {
          console.error('[AI] Gemini request failed', {
            category,
            ...(status !== undefined ? { status } : {}),
            errorName,
            ...(errorCode !== undefined ? { errorCode } : {}),
          });
        };

        if (isAbort || status === 408 || status === 504) {
          logDiagnostic('timeout');
          throw new AiServiceError(
            'AI Health Assistant request timed out. Please try again shortly.',
            504,
          );
        }
        if (
          status === 401 ||
          status === 403 ||
          (status === 400 &&
            (errMessage.includes('api key') || errMessage.includes('api_key_invalid')))
        ) {
          logDiagnostic('auth_error');
          throw new AiServiceError(
            'AI Health Assistant is currently unavailable because the Gemini API key is invalid or unauthorized.',
            503,
          );
        }
        if (status === 404) {
          logDiagnostic('model_not_found');
          throw new AiServiceError(
            'AI Health Assistant is currently unavailable because the configured Gemini model is not found or unsupported.',
            503,
          );
        }
        if (status === 429) {
          logDiagnostic('rate_limit');
          throw new AiServiceError(
            'AI service is temporarily busy. Please try again shortly.',
            429,
          );
        }
        if (
          status === 503 ||
          errMessage.includes('overloaded') ||
          errMessage.includes('unavailable')
        ) {
          logDiagnostic('provider_unavailable');
          throw new AiServiceError(
            'AI service is temporarily unavailable. Please try again shortly.',
            503,
          );
        }
        if (status === 500) {
          logDiagnostic('provider_error');
          throw new AiServiceError(
            'AI service is temporarily unavailable. Please try again shortly.',
            502,
          );
        }

        const isNetworkError =
          (err instanceof TypeError && errMessage.includes('fetch')) ||
          (errorCode !== undefined &&
            ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN'].includes(
              errorCode,
            )) ||
          errMessage.includes('fetch failed') ||
          errMessage.includes('network');

        if (isNetworkError) {
          logDiagnostic('network_error');
          throw new AiServiceError(
            'Unable to reach the AI service right now. Please try again shortly.',
            503,
          );
        }

        logDiagnostic('unexpected_error');
        throw new AiServiceError(
          'Unable to process your request with the AI assistant right now.',
          502,
        );
      } finally {
        clearTimeout(timeoutHandle);
      }
    },
  };
}
