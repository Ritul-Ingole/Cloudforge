/** The estimate every caller and the mock use: one token per 3.5 characters, rounded up (AI.md section 4.1). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}
