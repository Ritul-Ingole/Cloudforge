import type { Role } from '@cloudforge/contracts';

export type UserDto = {
  id: string;
  displayName: string;
  githubLogin: string | null;
  email: string | null;
  avatarUrl: string | null;
};

export type SessionDto = {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
  memberships: { organization: { id: string; slug: string; name: string }; role: Role }[];
};

type UserFields = {
  id: string;
  displayName: string;
  githubLogin: string | null;
  email: string | null;
  avatarUrl: string | null;
};

export function toUserDto(user: UserFields): UserDto {
  return {
    id: user.id,
    displayName: user.displayName,
    githubLogin: user.githubLogin,
    email: user.email,
    avatarUrl: user.avatarUrl,
  };
}

export function toSessionDto(input: {
  user: UserFields;
  csrfToken: string;
  expiresAt: Date;
  memberships: { organization: { id: string; slug: string; name: string }; role: Role }[];
}): SessionDto {
  return {
    user: toUserDto(input.user),
    csrfToken: input.csrfToken,
    expiresAt: input.expiresAt.toISOString(),
    memberships: input.memberships.map((m) => ({
      organization: { id: m.organization.id, slug: m.organization.slug, name: m.organization.name },
      role: m.role,
    })),
  };
}
