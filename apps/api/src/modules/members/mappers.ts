import type { MemberDto } from '@cloudforge/contracts';
import type { MemberRow } from '@cloudforge/application';
import { toUserDto } from '../session/mappers.js';

export function toMemberDto(member: MemberRow): MemberDto {
  return { user: toUserDto(member.user), role: member.role, createdAt: member.createdAt.toISOString() };
}
