import { z } from 'zod';
import { IsoDateTimeSchema, PrincipalRefSchema, UuidSchema } from '../common.js';
import { ROLES } from '../enums.js';

const RoleSchema = z.enum(ROLES);

/** Organization slug: 3 to 40 characters, lowercase letters, digits and hyphens, no leading or trailing hyphen. */
export const OrgSlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/, 'must be a DNS-like slug');

const OrgNameSchema = z.string().trim().min(1).max(100);

export const UserDtoSchema = z.strictObject({
  id: UuidSchema,
  displayName: z.string(),
  githubLogin: z.string().nullable(),
  email: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
export type UserDto = z.infer<typeof UserDtoSchema>;

/**
 * `role` is null when the caller is an API key (keys have no role). API.md section 3 types it as
 * `Role`; this is a deliberate, documented deviation.
 */
export const OrganizationDtoSchema = z.strictObject({
  id: UuidSchema,
  slug: z.string(),
  name: z.string(),
  role: RoleSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type OrganizationDto = z.infer<typeof OrganizationDtoSchema>;

export const MemberDtoSchema = z.strictObject({
  user: UserDtoSchema,
  role: RoleSchema,
  createdAt: IsoDateTimeSchema,
});
export type MemberDto = z.infer<typeof MemberDtoSchema>;

/** An invitation as listed. It never contains the token or its hash. */
export const InvitationDtoSchema = z.strictObject({
  id: UuidSchema,
  role: RoleSchema,
  expiresAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
  acceptedAt: IsoDateTimeSchema.nullable(),
  revokedAt: IsoDateTimeSchema.nullable(),
  createdBy: PrincipalRefSchema,
});
export type InvitationDto = z.infer<typeof InvitationDtoSchema>;

/** The only response that carries the invitation token, shown once. */
export const CreateInvitationResponseSchema = z.strictObject({
  invitation: InvitationDtoSchema,
  token: z.string(),
  acceptUrl: z.string(),
});
export type CreateInvitationResponse = z.infer<typeof CreateInvitationResponseSchema>;

export const CreateOrganizationRequestSchema = z.strictObject({ name: OrgNameSchema, slug: OrgSlugSchema });
export type CreateOrganizationRequest = z.infer<typeof CreateOrganizationRequestSchema>;

export const UpdateOrganizationRequestSchema = z.strictObject({ name: OrgNameSchema });
export type UpdateOrganizationRequest = z.infer<typeof UpdateOrganizationRequestSchema>;

export const UpdateMemberRoleRequestSchema = z.strictObject({ role: RoleSchema });
export type UpdateMemberRoleRequest = z.infer<typeof UpdateMemberRoleRequestSchema>;

export const CreateInvitationRequestSchema = z.strictObject({
  role: RoleSchema,
  expiresInDays: z.number().int().min(1).max(7).optional(),
});
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequestSchema>;

export const AcceptInvitationRequestSchema = z.strictObject({ token: z.string().min(1).max(200) });
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequestSchema>;
