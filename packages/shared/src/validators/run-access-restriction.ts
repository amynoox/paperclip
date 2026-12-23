import { z } from "zod";

const reasonSchema = z.string().trim().min(1).max(4000);

/** Body of the gesture that closes the content of one finished run (STUDIO-0186). */
export const restrictRunAccessSchema = z.object({
  reason: reasonSchema,
  /** The task that asked for it, when there is one. */
  sourceIssueId: z.string().uuid().nullish(),
}).strict();

/** Body of the gesture that opens it again. */
export const liftRunAccessRestrictionSchema = z.object({ reason: reasonSchema }).strict();
