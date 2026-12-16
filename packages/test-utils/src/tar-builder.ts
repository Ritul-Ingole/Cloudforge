import { gzipSync } from 'node:zlib';

export type TarEntry = {
  /** Written exactly as given, so `../escape.txt` and `/etc/passwd` are possible. */
  name: string;
  type?: 'file' | 'dir' | 'symlink' | 'hardlink' | 'fifo' | 'chardev' | 'blockdev';
  content?: string | Uint8Array;
  /** Link target for `symlink` and `hardlink`. */
  linkname?: string;
  mode?: number;
};

const TYPE_FLAGS = {
  file: '0',
  hardlink: '1',
  symlink: '2',
  chardev: '3',
  blockdev: '4',
  dir: '5',
  fifo: '6',
} as const;

function put(block: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) throw new Error(`tar-builder: field too long: ${value.slice(0, 40)}`);
  bytes.copy(block, offset);
}

function octal(value: number, digits: number): string {
  return `${value.toString(8).padStart(digits - 1, '0')}\0`;
}

function splitName(name: string): { prefix: string; name: string } {
  if (Buffer.byteLength(name) <= 100) return { prefix: '', name };
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100) return { prefix, name: rest };
  }
  throw new Error('tar-builder: name too long for ustar');
}

function header(entry: TarEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  const type = entry.type ?? 'file';
  const { prefix, name } = splitName(entry.name);
  put(block, 0, 100, name);
  put(block, 100, 8, octal(entry.mode ?? (type === 'dir' ? 0o755 : 0o644), 8));
  put(block, 108, 8, octal(0, 8));
  put(block, 116, 8, octal(0, 8));
  put(block, 124, 12, octal(size, 12));
  put(block, 136, 12, octal(0, 12));
  block.fill(0x20, 148, 156); // checksum field counts as spaces
  put(block, 156, 1, TYPE_FLAGS[type]);
  if (entry.linkname !== undefined) put(block, 157, 100, entry.linkname);
  put(block, 257, 6, 'ustar\0');
  put(block, 263, 2, '00');
  put(block, 345, 155, prefix);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

/**
 * Writes raw ustar bytes (optionally gzipped) for tests, including malicious entries that a real
 * `tar` command would refuse to create. Only regular files carry data.
 */
export function buildTar(entries: TarEntry[], opts: { gzip?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data =
      (entry.type ?? 'file') === 'file' && entry.content !== undefined
        ? Buffer.from(entry.content)
        : Buffer.alloc(0);
    parts.push(header(entry, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const tar = Buffer.concat(parts);
  return opts.gzip === true ? gzipSync(tar) : tar;
}
