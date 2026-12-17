import { z } from 'zod';

export const healthAssistantMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(1000),
});

export const healthAssistantRequestSchema = z.object({
  message: z
    .string()
    .trim()
    .min(2, 'Please enter a health question (at least 2 characters).')
    .max(1000, 'Message cannot exceed 1000 characters.'),
  history: z
    .array(healthAssistantMessageSchema)
    .max(10, 'Conversation context is limited to the last 10 messages.')
    .default([])
    .superRefine((history, ctx) => {
      if (history.length === 0) return;

      if (history[0].role !== 'user') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Conversation history must start with a user message.',
          path: [0, 'role'],
        });
      }

      for (let i = 1; i < history.length; i += 1) {
        if (history[i].role === history[i - 1].role) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Conversation history must alternate between user and assistant messages.',
            path: [i, 'role'],
          });
        }
      }
    }),
});

export type HealthAssistantRequest = z.infer<typeof healthAssistantRequestSchema>;
