/**
 * Escapes one user-derived string for a Terraform template. `${` becomes `$${` and `%{` becomes `%%{`, so
 * Terraform reads the text literally and cannot evaluate it as an expression or directive.
 *
 * Call it once, on the raw value. Strings the generator builds itself (module references, secret
 * references) are not escaped.
 *
 * @see docs/specs/TERRAFORM_EXECUTION.md#5-generated-configuration
 */
export function escapeTerraformString(value: string): string {
  // Function replacements: in a plain replacement string, `$$` is read as one `$`, which would undo the escape.
  return value.replaceAll('${', () => '$${').replaceAll('%{', () => '%%{');
}
