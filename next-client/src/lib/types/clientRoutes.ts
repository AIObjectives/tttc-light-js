import { z } from "zod";

export const feedbackRequest = z.object({
  userId: z.string().nullable(),
  text: z.string(),
});

export type FeedbackRequest = z.infer<typeof feedbackRequest>;

/** Express replies with a success flag, or the standard error body */
export const feedbackResponse = z.union([
  z.object({ success: z.literal(true) }),
  z.object({ error: z.object({ message: z.string() }) }),
]);

export type FeedbackResponse = z.infer<typeof feedbackResponse>;
