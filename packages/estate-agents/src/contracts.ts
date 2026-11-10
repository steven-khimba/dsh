import { z } from 'zod';

/** Shared account-gateway and isolated-runtime input contracts. */
export const estateCampaignContentSchema = z.object({
  headline: z.string().trim().min(1).max(140),
  description: z.string().trim().min(1).max(6000),
  features: z.array(z.string().trim().min(1).max(300)).max(15),
  socialCaptions: z.array(z.string().trim().min(1).max(1500)).min(1).max(6),
  approvalEmail: z.string().trim().min(1).max(5000),
}).strict();

export const estateAssistantMessageSchema = z.string().trim().min(1).max(4000);
export const estatePropertyCategory = z.enum(['residential', 'new_homes', 'commercial', 'farm', 'stud_farm', 'development_land']);

export type EstateCampaignContent = z.infer<typeof estateCampaignContentSchema>;
