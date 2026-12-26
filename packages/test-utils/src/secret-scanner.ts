/**
 * Looks for planted secret values in everything a system emitted (CF-078, T-SEC-12). A test collects text per
 * channel, then asks which planted values appear in it, raw or encoded. Failure messages name the channel, the source
 * and the planted name; the only value they print is the random test value itself.
 *
 * @see docs/security/SECURITY_RULES.md#2-product-security-baseline-code-rules
 */

export type ScanChannel =
  | 'log'
  | 'event'
  | 'outbox'
  | 'audit'
  | 'api-response'
  | 'operation-log'
  | 'ai-request'
  | 'ai-record'
  | 'webhook-body'
  | 'database';

export type SecretFinding = { name: string; channel: ScanChannel; source: string; form: string };

/** The ways a value can be written down. Base64 is given for all three byte alignments inside a longer input. */
function formsOf(value: string): [string, string][] {
  const forms: [string, string][] = [
    ['raw', value],
    ['json', JSON.stringify(value).slice(1, -1)],
    ['url', encodeURIComponent(value)],
  ];
  for (const encoding of ['base64', 'base64url'] as const) {
    for (let offset = 0; offset < 3; offset += 1) {
      const encoded = Buffer.concat([Buffer.alloc(offset), Buffer.from(value)]).toString(encoding);
      // Drop the characters that also depend on the neighbouring bytes.
      const from = Math.ceil((offset * 4) / 3);
      const to = Math.floor(((offset + Buffer.byteLength(value)) * 4) / 3);
      forms.push([`${encoding}+${String(offset)}`, encoded.slice(from, to)]);
    }
  }
  return forms;
}

const asText = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : JSON.stringify({ value }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

export function createSecretScanner() {
  const planted = new Map<string, string>();
  const texts: { channel: ScanChannel; source: string; text: string }[] = [];

  const add = (channel: ScanChannel, source: string, value: unknown): void => {
    texts.push({ channel, source, text: asText(value) });
  };

  function findings(): SecretFinding[] {
    const out: SecretFinding[] = [];
    for (const [name, value] of planted) {
      const forms = formsOf(value);
      for (const { channel, source, text } of texts) {
        const hit = forms.find(([, form]) => text.includes(form));
        if (hit !== undefined) out.push({ name, channel, source, form: hit[0] });
      }
    }
    return out;
  }

  return {
    plant(name: string, value: string): void {
      if (value.length < 12) throw new Error(`the planted value ${name} is too short to search for`);
      planted.set(name, value);
    },
    add,
    /** A pino destination: `pino(options, scanner.logDestination)`. */
    logDestination: {
      write(line: string): void {
        add('log', 'logger', line);
      },
    },
    /** How many texts each channel has, so a test can prove it collected something. */
    count: (channel: ScanChannel): number => texts.filter((t) => t.channel === channel).length,
    findings,
    assertClean(): void {
      const found = findings();
      if (found.length === 0) return;
      const lines = found.map(
        (f) => `${f.name} (${planted.get(f.name) ?? ''}) in ${f.channel} [${f.source}] as ${f.form}`,
      );
      throw new Error(`planted secrets were found:\n${[...new Set(lines)].join('\n')}`);
    },
  };
}
export type SecretScanner = ReturnType<typeof createSecretScanner>;
