// Types for scripts/review-bootstrap-plan.mjs, so that tests import it with checked signatures.

export type ReviewResult = {
  mode: 'plan' | 'after-apply';
  account: string;
  creates: number;
  types: Record<string, number>;
  deferred: string[];
  findings: string[];
  provisionerPolicy: string | null;
};

export type ReviewOptions = { templatesDir: string };

export type IoLike = { out(text: string): void; err(text: string): void };

export const REGION: string;
export const PLACEHOLDER_VPC_ID: string;
export const EXPECTED_CREATES: number;
export const STATE_DATA_ADDRESS: string;
export const ALLOWED_TYPES: Set<string>;
export const RESOURCE_STAR_ACTIONS: Set<string>;

export class InputError extends Error {}

export function mask(text: string): string;
export function renderTemplate(text: string, values: Record<string, string>): string;
export function templateValues(input: {
  account: string;
  suffix: string;
  principals: string[];
}): Record<string, string>;
export function renderedDocuments(
  templatesDir: string,
  values: Record<string, string>,
): Record<string, unknown>;
export function checkDocument(
  doc: unknown,
  kind: 'role' | 'trust' | 'bucket',
  label: string,
  region?: string,
): string[];
export function reviewPlan(plan: unknown, options: ReviewOptions): ReviewResult;
export function reviewState(state: unknown): ReviewResult;
export function formatResult(result: ReviewResult): string;
export function main(argv: string[], stdin: string, io?: IoLike): number;
