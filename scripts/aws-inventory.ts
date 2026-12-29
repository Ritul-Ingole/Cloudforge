// The AWS inventory (CF-085): `pnpm aws:inventory [--profile <name>] [--json] [--checklist]`.
// Read-only. It lists what exists in the allowed AWS account and regions, compares it with the environments in the
// database (SELECT only), and exits 0 only when nothing but bootstrap resources is left. Exit codes: 0 clean,
// 2 usage or allowlist, 3 findings, 4 a query failed or was denied (the result is unknown).
// It prints the database host and name, never the connection string or a password.
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig } from '@cloudforge/config';
import { createDb } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import {
  AWS_INVENTORY_EXIT as EXIT,
  callerAccount,
  checklistText,
  createInventoryClients,
  exitCodeOf,
  formatReport,
  inventoryRegion,
  parseEnvironments,
} from '@cloudforge/provisioner';
import type { InventoryEnvironment, RegionReport } from '@cloudforge/provisioner';

export type InventorySettings = {
  allowedAccountIds: readonly string[];
  allowedRegions: readonly string[];
  /** `host:port/database`, for display. Never the URL. */
  databaseLabel: string;
  databaseUrl: string;
  databasePoolSize: number;
};

export type InventoryIo = { out(line: string): void; err(line: string): void };

/** The steps that touch AWS or the database, injectable for tests. */
export type InventoryDeps = {
  accountOf(region: string): Promise<string>;
  listEnvironments(settings: InventorySettings): Promise<InventoryEnvironment[]>;
  sweep(region: string, environments: InventoryEnvironment[], now: Date): Promise<RegionReport>;
  now(): Date;
  close(): Promise<void>;
};

const USAGE = 'Usage: pnpm aws:inventory [--profile <name>] [--json] [--checklist]';

type Args = { profile: string | null; json: boolean; checklist: boolean };

/** Parses the options, or returns the usage problem. */
export function parseArgs(argv: readonly string[]): Args | string {
  const out: Args = { profile: null, json: false, checklist: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg === '--json') out.json = true;
    else if (arg === '--checklist') out.checklist = true;
    else if (arg === '--profile') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--') || value === '')
        return `--profile needs a name. ${USAGE}`;
      out.profile = value;
      i += 1;
    } else return `Unknown option ${arg}. ${USAGE}`;
  }
  return out;
}

/** `host:port/database` from a connection URL. The password and user are dropped. */
export function databaseLabelOf(url: string): string {
  const u = new URL(url);
  return `${u.hostname}:${u.port === '' ? '5432' : u.port}/${decodeURIComponent(u.pathname.replace(/^\//, ''))}`;
}

/**
 * Runs the inventory and returns the exit code. Every failure that makes the result unknown returns 4; nothing is
 * reported clean unless every query succeeded.
 */
export async function runAwsInventory(
  argv: readonly string[],
  settings: InventorySettings | null,
  deps: InventoryDeps,
  io: InventoryIo,
): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    io.err(args);
    return EXIT.usage;
  }
  if (args.checklist) {
    io.out(
      checklistText({
        profile: args.profile ?? '<profile>',
        region: settings?.allowedRegions[0] ?? '<region>',
      }),
    );
    return EXIT.clean;
  }
  if (settings === null) {
    io.err('The configuration is invalid. Fix the variables named above and run again.');
    return EXIT.usage;
  }
  if (settings.allowedAccountIds.length === 0) {
    io.err('AWS_ALLOWED_ACCOUNT_IDS is not set. The inventory refuses to run without an account allowlist.');
    return EXIT.usage;
  }
  if (args.profile !== null) process.env.AWS_PROFILE = args.profile;
  const regions = [...settings.allowedRegions];
  const first = regions[0] ?? '';

  let account: string;
  try {
    account = await deps.accountOf(first);
  } catch (err) {
    io.err(`FAILED identity query (sts:GetCallerIdentity): ${describe(err)}. The result is unknown.`);
    return EXIT.unknown;
  }
  if (!settings.allowedAccountIds.includes(account)) {
    io.err(`The signed-in account ${account} is not in AWS_ALLOWED_ACCOUNT_IDS. Nothing was inspected.`);
    return EXIT.usage;
  }

  let environments: InventoryEnvironment[];
  try {
    environments = await deps.listEnvironments(settings);
  } catch (err) {
    io.err(`FAILED database query (environments): ${describe(err)}. The result is unknown.`);
    return EXIT.unknown;
  }

  const now = deps.now();
  const reports: RegionReport[] = [];
  for (const region of regions) {
    reports.push(await deps.sweep(region, environments, now));
  }
  const code = exitCodeOf(reports);
  const header = `Profile ${args.profile ?? '(default chain)'}; database ${settings.databaseLabel}`;
  if (args.json) {
    io.out(
      JSON.stringify(
        { account, database: settings.databaseLabel, exitCode: code, regions: reports },
        null,
        2,
      ),
    );
  } else {
    io.out(header);
    io.out(formatReport(reports, account));
  }
  return code;
}

/** The error name and message, truncated. Never a stack or a connection string. */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  return err.message === '' ? err.name : `${err.name}: ${err.message.slice(0, 200)}`;
}

/** The real dependencies: the default credential chain (AWS_PROFILE), and a read of the environments table. */
export function realDeps(): InventoryDeps {
  let db: Db | null = null;
  const handle = (settings: InventorySettings): Db => {
    db ??= createDb({ url: settings.databaseUrl, poolSize: settings.databasePoolSize });
    return db;
  };
  return {
    accountOf: (region) => callerAccount(region),
    listEnvironments: async (settings) => {
      const rows = await handle(settings).raw.query<{
        id: string;
        status: string;
        expires_at: Date;
        created_at: Date;
      }>(
        `SELECT e.id::text AS id, e.status::text AS status, e.expires_at, e.created_at
           FROM environments e
           JOIN deployment_targets t ON t.id = e.target_id
          WHERE t.kind = 'aws'`,
        [],
      );
      return parseEnvironments(rows);
    },
    sweep: (region, environments, now) =>
      inventoryRegion({ clients: createInventoryClients(region), region, environments, now }),
    now: () => new Date(),
    close: async () => {
      await db?.close();
      db = null;
    },
  };
}

async function main(): Promise<void> {
  let settings: InventorySettings | null = null;
  try {
    const config = loadConfig('worker');
    settings = {
      allowedAccountIds: config.aws.allowedAccountIds,
      allowedRegions: config.aws.allowedRegions,
      databaseLabel: databaseLabelOf(config.database.url),
      databaseUrl: config.database.url,
      databasePoolSize: config.database.poolSize,
    };
  } catch (err) {
    if (err instanceof ConfigError) {
      for (const issue of err.issues) process.stderr.write(`${issue.variable}: ${issue.reason}\n`);
    } else {
      process.stderr.write('Invalid configuration\n');
    }
  }
  const io = {
    out: (line: string) => process.stdout.write(`${line}\n`),
    err: (line: string) => process.stderr.write(`${line}\n`),
  };
  const deps = realDeps();
  try {
    process.exitCode = await runAwsInventory(process.argv.slice(2), settings, deps, io);
  } finally {
    await deps.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
