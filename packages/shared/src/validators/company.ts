import { z } from "zod";
import {
  COMPANY_STATUSES,
  ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES,
} from "../constants.js";
import { objectWithoutDefaults } from "./partial.js";

const logoAssetIdSchema = z.string().guid().nullable().optional();
const feedbackDataSharingTermsVersionSchema = z.string().min(1).nullable().optional();

const interactionResolverKindGovernanceSchema = z.object({
  defaultPolicy: z.enum(ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES).optional(),
  cap: z.enum(ISSUE_THREAD_INTERACTION_RESOLVER_POLICIES).optional(),
}).strict();

export const interactionResolverGovernanceSchema = z.object({
  // STUDIO-0087: OFF unless `enabled: true`. When on, a card that wakes its addressee on a task of its own
  // (addresseeWakeIssueId) also passes the unresolved blockers of that task. No install turns it on.
  addresseeWakeOnBlockedIssue: z.object({ enabled: z.boolean().optional() }).strict().optional(),
  suggest_tasks: interactionResolverKindGovernanceSchema.optional(),
  ask_user_questions: interactionResolverKindGovernanceSchema.optional(),
  request_confirmation: interactionResolverKindGovernanceSchema.optional(),
  request_checkbox_confirmation: interactionResolverKindGovernanceSchema.optional(),
  request_item_verdicts: interactionResolverKindGovernanceSchema.optional(),
  // STUDIO-0089: the delays of a question between roles left without an answer (the addressee's relaunch, then
  // the card to its manager); `enabled: false` switches both off for the company.
  unansweredAgentQuestion: z.object({
    enabled: z.boolean().optional(),
    relaunchAfterMinutes: z.number().int().min(1).max(1440).optional(),
    managerAfterMinutes: z.number().int().min(1).max(1440).optional(),
  }).strict().optional(),
  // STUDIO-0128: the owner receives only decisions. `technicalGestureAgentId` names the role to which a card asking a
  // person for a technical gesture is re-addressed (none: not re-addressed). The two delays: a card to a person left
  // unanswered, and a task held by a person that blocks a role's task, wake the CEO once after them.
  // `enabled: false` switches the whole piece off for the company.
  ownerAttention: z.object({
    enabled: z.boolean().optional(),
    technicalGestureAgentId: z.string().guid().nullable().optional(),
    unansweredCardAfterMinutes: z.number().int().min(1).max(10080).optional(),
    personBlockerAfterMinutes: z.number().int().min(1).max(10080).optional(),
  }).strict().optional(),
}).strict().default({});

export const createCompanySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  budgetMonthlyCents: z.number().int().nonnegative().optional().default(0),
  defaultResponsibleUserId: z.string().min(1).nullable().optional(),
});

export type CreateCompany = z.infer<typeof createCompanySchema>;

export const updateCompanySchema = objectWithoutDefaults(
  createCompanySchema
    .partial()
    .extend({
      status: z.enum(COMPANY_STATUSES).optional(),
      spentMonthlyCents: z.number().int().nonnegative().optional(),
      // PAP-749 task 1d-lite: the default decision owner (a user). `null` clears
      // it, sending ownerless cards back to Unassigned.
      defaultDecisionOwnerUserId: z.string().min(1).nullable().optional(),
      // PAP-749 task 1d: the budget owner (a user). `null` leaves budget hard
      // stops in the Company view only.
      budgetOwnerUserId: z.string().min(1).nullable().optional(),
      requireBoardApprovalForNewAgents: z.boolean().optional(),
      interactionResolverGovernance: interactionResolverGovernanceSchema.optional(),
      feedbackDataSharingEnabled: z.boolean().optional(),
      feedbackDataSharingConsentAt: z.coerce.date().nullable().optional(),
      feedbackDataSharingConsentByUserId: z.string().min(1).nullable().optional(),
      feedbackDataSharingTermsVersion: feedbackDataSharingTermsVersionSchema,
      logoAssetId: logoAssetIdSchema,
    }),
);

export type UpdateCompany = z.infer<typeof updateCompanySchema>;

export const updateCompanyBrandingSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    logoAssetId: logoAssetIdSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined
      || value.description !== undefined
      || value.logoAssetId !== undefined,
    "At least one branding field must be provided",
  );

export type UpdateCompanyBranding = z.infer<typeof updateCompanyBrandingSchema>;
