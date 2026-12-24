import type { AppError } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { assertWebhookUrlAllowed, classifyAddress } from '../src/domain/ssrf.js';

const noDns = (): Promise<string[]> =>
  Promise.reject(new Error('DNS must not be used for a literal address'));
const publicDns = (): Promise<string[]> => Promise.resolve(['93.184.216.34']);

async function verdict(
  url: string,
  o: { allowLocalhost?: boolean; resolve?: (host: string) => Promise<string[]> } = {},
): Promise<'allowed' | 'forbidden'> {
  try {
    await assertWebhookUrlAllowed(url, {
      allowLocalhost: o.allowLocalhost ?? false,
      resolve: o.resolve ?? publicDns,
    });
    return 'allowed';
  } catch (err) {
    if ((err as { code?: string }).code === 'WEBHOOK_URL_FORBIDDEN') return 'forbidden';
    throw err;
  }
}

describe('T-SEC-11: classifyAddress', () => {
  it.each([
    ['10.0.0.1', 'forbidden'],
    ['10.255.255.255', 'forbidden'],
    ['172.16.0.1', 'forbidden'],
    ['172.31.255.255', 'forbidden'],
    ['172.32.0.1', 'public'],
    ['172.15.255.255', 'public'],
    ['192.168.1.1', 'forbidden'],
    ['169.254.169.254', 'forbidden'],
    ['100.64.0.1', 'forbidden'],
    ['100.127.255.255', 'forbidden'],
    ['100.128.0.1', 'public'],
    ['0.0.0.0', 'forbidden'],
    ['224.0.0.1', 'forbidden'],
    ['239.255.255.255', 'forbidden'],
    ['240.0.0.1', 'forbidden'],
    ['255.255.255.255', 'forbidden'],
    ['192.0.2.1', 'forbidden'],
    ['198.18.0.1', 'forbidden'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['93.184.216.34', 'public'],
    ['8.8.8.8', 'public'],
    ['::1', 'loopback'],
    ['::', 'forbidden'],
    ['fc00::1', 'forbidden'],
    ['fd12:3456::1', 'forbidden'],
    ['fe80::1', 'forbidden'],
    ['febf::1', 'forbidden'],
    ['ff02::1', 'forbidden'],
    ['2001:db8::1', 'forbidden'],
    ['64:ff9b::a00:1', 'forbidden'],
    ['64:ff9b::808:808', 'forbidden'],
    ['2002:c000:204::1', 'forbidden'],
    ['2002:808:808::1', 'forbidden'],
    ['::ffff:10.0.0.1', 'forbidden'],
    ['::ffff:a00:1', 'forbidden'],
    ['::ffff:169.254.169.254', 'forbidden'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:8.8.8.8', 'public'],
    ['::10.0.0.1', 'forbidden'],
    ['2606:4700:4700::1111', 'public'],
    ['2a00:1450:4001::1', 'public'],
    ['fe80::1%eth0', 'forbidden'],
    ['not an address', 'forbidden'],
  ] as const)('T-SEC-11: %s is %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected);
  });
});

describe('T-SEC-11: assertWebhookUrlAllowed', () => {
  it.each([
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/hook',
    'https://192.168.0.5/hook',
    'https://172.16.5.5/hook',
    'https://100.64.1.1/hook',
    'https://[::1]/hook',
    'https://[fc00::1]/hook',
    'https://[fe80::1]/hook',
    // hosts that the URL parser turns into an IPv4 address
    'https://2130706433/hook',
    'https://0x7f000001/hook',
    'https://0177.0.0.1/hook',
    'https://127.1/hook',
    'https://167772161/hook',
    'https://0x0a000001/hook',
    'https://012.0.0.1/hook',
    'https://10.1/hook',
    // IPv4-mapped IPv6 is written in hex after normalization
    'https://[::ffff:10.0.0.1]/hook',
    'https://[::ffff:a00:1]/hook',
    'https://[::ffff:169.254.169.254]/hook',
    'https://[64:ff9b::a00:1]/hook',
    'https://[2002:a00:1::]/hook',
  ])('T-SEC-11: %s is forbidden', async (url) => {
    expect(await verdict(url, { resolve: noDns })).toBe('forbidden');
  });

  it('T-SEC-11: a public host name is allowed over https and its addresses are returned', async () => {
    const out = await assertWebhookUrlAllowed('https://hooks.example.com/in?x=1', {
      allowLocalhost: false,
      resolve: publicDns,
    });
    expect(out.url.host).toBe('hooks.example.com');
    expect(out.addresses).toEqual(['93.184.216.34']);
  });

  it('T-SEC-11: http is forbidden except for localhost and 127.0.0.1 with the flag on', async () => {
    expect(await verdict('http://hooks.example.com/in')).toBe('forbidden');
    expect(await verdict('http://127.0.0.1:9000/in')).toBe('forbidden');
    expect(await verdict('http://localhost:9000/in', { resolve: () => Promise.resolve(['127.0.0.1']) })).toBe(
      'forbidden',
    );
    expect(await verdict('http://127.0.0.1:9000/in', { allowLocalhost: true, resolve: noDns })).toBe(
      'allowed',
    );
    expect(
      await verdict('http://localhost:9000/in', {
        allowLocalhost: true,
        resolve: () => Promise.resolve(['::1', '127.0.0.1']),
      }),
    ).toBe('allowed');
    expect(
      await verdict('https://localhost/in', {
        allowLocalhost: true,
        resolve: () => Promise.resolve(['127.0.0.1']),
      }),
    ).toBe('allowed');
  });

  it('T-SEC-11: the flag never opens private ranges, other loopback hosts or http for other names', async () => {
    const on = { allowLocalhost: true };
    expect(await verdict('http://10.0.0.1/in', { ...on, resolve: noDns })).toBe('forbidden');
    expect(await verdict('http://[::1]:9000/in', { ...on, resolve: noDns })).toBe('forbidden');
    expect(await verdict('http://127.0.0.2:9000/in', { ...on, resolve: noDns })).toBe('forbidden');
    expect(await verdict('http://hooks.example.com/in', { ...on })).toBe('forbidden');
    // a name that resolves to loopback is forbidden unless the name itself is localhost
    expect(
      await verdict('https://evil.example.com/in', { ...on, resolve: () => Promise.resolve(['127.0.0.1']) }),
    ).toBe('forbidden');
  });

  it('T-SEC-11: one forbidden address among the resolved ones forbids the host', async () => {
    expect(
      await verdict('https://rebind.example.com/in', {
        resolve: () => Promise.resolve(['93.184.216.34', '10.0.0.5']),
      }),
    ).toBe('forbidden');
    expect(
      await verdict('https://rebind.example.com/in', { resolve: () => Promise.resolve(['::ffff:10.0.0.1']) }),
    ).toBe('forbidden');
  });

  it('T-SEC-11: an empty or failed resolution is forbidden', async () => {
    expect(await verdict('https://nothing.example.com/in', { resolve: () => Promise.resolve([]) })).toBe(
      'forbidden',
    );
    expect(
      await verdict('https://nothing.example.com/in', {
        resolve: () => Promise.reject(new Error('ENOTFOUND')),
      }),
    ).toBe('forbidden');
  });

  it.each([
    'ftp://hooks.example.com/in',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@hooks.example.com/in',
    'https://user@hooks.example.com/in',
    'hooks.example.com/in',
    '',
    'https://',
  ])('T-SEC-11: %j is forbidden', async (url) => {
    expect(await verdict(url)).toBe('forbidden');
  });

  it('T-SEC-11: the error is fixed and never echoes the URL, the host or an address', async () => {
    for (const url of ['https://10.0.0.1/secret-path', 'https://rebind.example.com/secret-path']) {
      const error = await assertWebhookUrlAllowed(url, {
        allowLocalhost: false,
        resolve: () => Promise.resolve(['10.9.8.7']),
      }).then(
        () => {
          throw new Error('expected a refusal');
        },
        (err: unknown) => err as AppError,
      );
      expect(error.code).toBe('WEBHOOK_URL_FORBIDDEN');
      expect(error.message).toBe('The webhook URL is not allowed.');
      const text = JSON.stringify({ m: error.message, d: error.details });
      for (const leak of ['10.0.0.1', '10.9.8.7', 'rebind', 'secret-path']) expect(text).not.toContain(leak);
    }
  });
});
