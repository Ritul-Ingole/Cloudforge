import { z } from 'zod';
import { IsoDateTimeSchema } from '../common.js';
import { OrgPolicySettingsSchema } from '../org-policy.js';

/** The org policy with its version. The version is also the ETag. */
export const OrgPolicyDtoSchema = z.strictObject({
  version: z.number().int().min(1),
  settings: OrgPolicySettingsSchema,
  updatedAt: IsoDateTimeSchema,
});
export type OrgPolicyDto = z.infer<typeof OrgPolicyDtoSchema>;

export const UpdateOrgPolicyRequestSchema = z.strictObject({ settings: OrgPolicySettingsSchema });
export type UpdateOrgPolicyRequest = z.infer<typeof UpdateOrgPolicyRequestSchema>;
