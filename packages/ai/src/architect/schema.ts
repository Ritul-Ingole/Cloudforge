/**
 * The Architect output schema is defined once in `@cloudforge/contracts` (AI.md section 4.4). This module re-exports it
 * so the AI package has one import path for it.
 */
export { ArchitectProposalSchema } from '@cloudforge/contracts';
export type { ArchitectProposal } from '@cloudforge/contracts';
