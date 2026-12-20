import { describe, expect, it } from 'vitest';
import { escapeTerraformString } from '../../src/index.js';

describe('Terraform string escaping', () => {
  const table: Array<[string, string]> = [
    ['${file("/etc/passwd")}', '$${file("/etc/passwd")}'],
    ['%{if true}x%{endif}', '%%{if true}x%%{endif}'],
    ['$${x}', '$$${x}'],
    ['plain text', 'plain text'],
    ['a $ alone, a { alone and a % alone', 'a $ alone, a { alone and a % alone'],
    ['', ''],
  ];

  for (const [raw, escaped] of table) {
    it(`T-TF-03 escapes ${JSON.stringify(raw)} to ${JSON.stringify(escaped)}`, () => {
      expect(escapeTerraformString(raw)).toBe(escaped);
    });
  }
});
