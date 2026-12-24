import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '@cloudforge/core';

/**
 * The SSRF guard of webhook URLs (EVENTS.md section 6, THREAT_MODEL TM-14). It runs when a subscription is created and
 * again before every delivery attempt, because DNS can change in between. The error text is fixed: it never echoes the
 * URL, the host or a resolved address.
 *
 * @see docs/specs/EVENTS.md#6-webhook-delivery
 */

const FORBIDDEN_MESSAGE = 'The webhook URL is not allowed.';

const forbidden = (): AppError => new AppError('WEBHOOK_URL_FORBIDDEN', FORBIDDEN_MESSAGE);

/** `public` may be used; `loopback` only when loopback is allowed and the host is `localhost` or `127.0.0.1`. */
export type AddressClass = 'public' | 'loopback' | 'forbidden';

type V4Range = readonly [base: number, bits: number];

const v4 = (a: number, b: number, c: number, d: number): number => ((a * 256 + b) * 256 + c) * 256 + d;

const FORBIDDEN_V4: readonly V4Range[] = [
  [v4(0, 0, 0, 0), 8], // "this" network
  [v4(10, 0, 0, 0), 8],
  [v4(100, 64, 0, 0), 10], // carrier-grade NAT
  [v4(169, 254, 0, 0), 16], // link-local, including the cloud metadata address
  [v4(172, 16, 0, 0), 12],
  [v4(192, 0, 0, 0), 24],
  [v4(192, 0, 2, 0), 24],
  [v4(192, 88, 99, 0), 24],
  [v4(192, 168, 0, 0), 16],
  [v4(198, 18, 0, 0), 15],
  [v4(198, 51, 100, 0), 24],
  [v4(203, 0, 113, 0), 24],
  [v4(224, 0, 0, 0), 4], // multicast
  [v4(240, 0, 0, 0), 4], // reserved, including the broadcast address
];

function inRange(value: number, [base, bits]: V4Range): boolean {
  const size = 2 ** (32 - bits);
  return value >= base && value < base + size;
}

function parseV4(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

function classifyV4(value: number): AddressClass {
  if (value >>> 24 === 127) return 'loopback';
  return FORBIDDEN_V4.some((r) => inRange(value, r)) ? 'forbidden' : 'public';
}

/** Sixteen bytes of an IPv6 text address, or null when it is not valid. Handles `::` and a dotted IPv4 tail. */
function parseV6(text: string): number[] | null {
  if (isIP(text) !== 6) return null;
  let head = text;
  let tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1] !== undefined) {
    const value = parseV4(dotted[1]);
    if (value === null) return null;
    tail = [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
    head = text.slice(0, text.length - dotted[1].length) + '0:0';
  }
  const [left = '', right, extra] = head.split('::');
  if (extra !== undefined) return null;
  const toGroups = (s: string): number[] => (s === '' ? [] : s.split(':').map((g) => Number.parseInt(g, 16)));
  const leftGroups = toGroups(left);
  const rightGroups = right === undefined ? [] : toGroups(right);
  const missing = 8 - leftGroups.length - rightGroups.length;
  if (right === undefined ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...leftGroups,
    ...new Array<number>(right === undefined ? 0 : missing).fill(0),
    ...rightGroups,
  ];
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  const bytes = groups.flatMap((g) => [g >> 8, g & 255]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

function classifyV6(b: number[]): AddressClass {
  const zeros = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = b;
  if (zeros(0, 15) && b[15] === 1) return 'loopback'; // ::1
  if (zeros(0, 16)) return 'forbidden'; // ::
  // IPv4-mapped (::ffff:a.b.c.d) takes the verdict of the IPv4 address inside it.
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return classifyV4(v4(b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0));
  }
  if (zeros(0, 12)) return 'forbidden'; // IPv4-compatible (deprecated)
  if (b0 === 0 && b1 === 0x64 && b2 === 0xff && b3 === 0x9b) return 'forbidden'; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (b0 === 0x20 && b1 === 0x02) return 'forbidden'; // 6to4 2002::/16
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) return 'forbidden'; // Teredo 2001::/32
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return 'forbidden'; // documentation 2001:db8::/32
  if (b0 === 0x01 && b1 === 0x00 && zeros(2, 8)) return 'forbidden'; // discard-only 100::/64
  if ((b0 & 0xfe) === 0xfc) return 'forbidden'; // unique local fc00::/7
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return 'forbidden'; // link-local fe80::/10
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return 'forbidden'; // site-local fec0::/10
  if (b0 === 0xff) return 'forbidden'; // multicast
  return 'public';
}

/** The class of one resolved or literal address. Anything that does not parse is forbidden. */
export function classifyAddress(address: string): AddressClass {
  if (address.includes('%')) return 'forbidden'; // a zone id never belongs to a public address
  const family = isIP(address);
  if (family === 4) {
    const value = parseV4(address);
    return value === null ? 'forbidden' : classifyV4(value);
  }
  if (family === 6) {
    const bytes = parseV6(address);
    return bytes === null ? 'forbidden' : classifyV6(bytes);
  }
  return 'forbidden';
}

export type WebhookUrlOptions = {
  /** `WEBHOOK_ALLOW_LOCALHOST`: allows `http` and loopback for the hosts `localhost` and `127.0.0.1` only. */
  allowLocalhost: boolean;
  /** All addresses of a host name. Defaults to the system resolver. Tests inject it. */
  resolve?: (host: string) => Promise<string[]>;
};

async function systemResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}

/**
 * Checks a webhook URL and returns the parsed URL with the addresses it resolves to. `new URL` normalizes the host
 * first, so decimal, hex, octal and short IPv4 forms (`2130706433`, `0x7f.1`) and bracketed IPv6 are judged by the
 * address they really are. Every address must be allowed; an empty or failed resolution is forbidden.
 *
 * @throws AppError `WEBHOOK_URL_FORBIDDEN` with a fixed message.
 */
export async function assertWebhookUrlAllowed(
  raw: string,
  o: WebhookUrlOptions,
): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw forbidden();
  }
  if (url.username !== '' || url.password !== '') throw forbidden();
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (host === '') throw forbidden();
  const localHost = o.allowLocalhost && (host === 'localhost' || host === '127.0.0.1');
  if (url.protocol === 'http:') {
    if (!localHost) throw forbidden();
  } else if (url.protocol !== 'https:') {
    throw forbidden();
  }

  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      addresses = await (o.resolve ?? systemResolve)(host);
    } catch {
      throw forbidden();
    }
  }
  if (addresses.length === 0) throw forbidden();
  for (const address of addresses) {
    const verdict = classifyAddress(address);
    if (verdict === 'forbidden' || (verdict === 'loopback' && !localHost)) throw forbidden();
  }
  return { url, addresses };
}
