import type { OrganizationDto, Role } from '@cloudforge/contracts';
import type { OrganizationRow } from '@cloudforge/db';

export function toOrganizationDto(org: OrganizationRow, role: Role): OrganizationDto {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    role,
    createdAt: org.createdAt.toISOString(),
  };
}
