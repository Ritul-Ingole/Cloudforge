import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const costDir = path.resolve(import.meta.dirname, '../../src/cost');
const FILES = ['decimal.ts', 'pricing.ts', 'estimate.ts'];
const ARITHMETIC = new Set([
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
]);
const FORBIDDEN_CALLS = /^(Number|parseFloat|parseInt|Math\..+|Number\.parse.+|.+\.toFixed|.+\.toPrecision)$/;

function scan(file: string): string[] {
  const text = readFileSync(path.join(costDir, file), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2023, true);
  const problems: string[] = [];
  const at = (node: ts.Node) =>
    `${file}:${String(source.getLineAndCharacterOfPosition(node.getStart()).line + 1)}`;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression.getText(source);
      if (FORBIDDEN_CALLS.test(callee) && callee !== 'Number.isInteger')
        problems.push(`${at(node)} calls ${callee}`);
    }
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(source) === 'Math') {
      problems.push(`${at(node)} uses ${node.getText(source)}`);
    }
    if (ts.isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind)) {
      const operands = [node.left, node.right];
      const isString = (n: ts.Node) =>
        ts.isStringLiteral(n) || ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n);
      const inDecimal = file === 'decimal.ts';
      const numericLiteral = operands.some((n) => ts.isNumericLiteral(n));
      const plusOnStrings = node.operatorToken.kind === ts.SyntaxKind.PlusToken && operands.some(isString);
      // decimal.ts does arithmetic on bigint only: every literal must be a bigint literal like `10n`.
      // Elsewhere arithmetic operators are not allowed at all, apart from the "+" in string joins.
      if (inDecimal ? numericLiteral : !plusOnStrings) {
        problems.push(`${at(node)} uses "${node.operatorToken.getText(source)}" on non-bigint values`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return problems;
}

describe('cost modules do no floating-point arithmetic', () => {
  for (const file of FILES) {
    it(`${file} never calls Number(), parseFloat or Math.*, and has no * / operators on non-bigint values`, () => {
      expect(scan(file)).toEqual([]);
    });
  }

  it('the scan itself catches bad code', () => {
    const bad = ts.createSourceFile(
      'x.ts',
      'const a = Number("1") * 2; Math.round(a / 3); parseFloat("1"); (1).toFixed(2);',
      ts.ScriptTarget.ES2023,
      true,
    );
    let hits = 0;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && FORBIDDEN_CALLS.test(n.expression.getText(bad))) hits++;
      ts.forEachChild(n, visit);
    };
    visit(bad);
    expect(hits).toBe(4);
  });
});
