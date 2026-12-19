// Dead-letter tooling for the LOCAL ElasticMQ queues: pnpm queue:dlq list | redrive --yes | purge --yes
// Refuses to run without QUEUE_ENDPOINT or with a host other than localhost / 127.0.0.1. There is no
// flag for AWS queues. It prints message ids, receive counts and operation ids, never message bodies.
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig } from '@cloudforge/config';
import { createSqsDlqAdmin } from '@cloudforge/queue';

export type DlqConfig = {
  endpoint: string | null;
  region: string;
  operationsUrl: string;
  dlqUrl: string;
};

export type DlqAdmin = ReturnType<typeof createSqsDlqAdmin>;

export type DlqIo = { out(line: string): void; err(line: string): void };

const LOCAL_ONLY =
  'queue:dlq supports the local ElasticMQ queues only; AWS queues are operated through RUNBOOKS.md after CF-086';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const LIST_LIMIT = 100;
const USAGE = 'Usage: pnpm queue:dlq list | redrive --yes | purge --yes';

/**
 * Runs one command and returns the exit code: 0 done, 1 refused or failed, 2 `--yes` is missing for a
 * command that changes the queue (what it would do is printed).
 */
export async function runQueueDlq(
  argv: string[],
  config: DlqConfig,
  io: DlqIo,
  makeAdmin: (cfg: DlqConfig) => DlqAdmin = (cfg) =>
    createSqsDlqAdmin({
      ...(cfg.endpoint === null ? {} : { endpoint: cfg.endpoint }),
      region: cfg.region,
      queueUrl: cfg.operationsUrl,
      dlqUrl: cfg.dlqUrl,
    }),
): Promise<number> {
  if (config.endpoint === null) {
    io.err(LOCAL_ONLY);
    return 1;
  }
  const host = URL.canParse(config.endpoint) ? new URL(config.endpoint).hostname : '';
  if (!LOCAL_HOSTS.has(host)) {
    io.err(`queue:dlq refuses this endpoint host; only localhost and 127.0.0.1 are allowed. ${LOCAL_ONLY}`);
    return 1;
  }
  const [command, ...flags] = argv;
  const yes = flags.includes('--yes');
  const unknown = flags.filter((f) => f !== '--yes');
  if (unknown.length > 0 || (command !== 'list' && command !== 'redrive' && command !== 'purge')) {
    io.err(USAGE);
    return 1;
  }
  const admin = makeAdmin(config);
  try {
    if (command === 'list') {
      const messages = await admin.list(LIST_LIMIT);
      if (messages.length === 0) {
        io.out('The dead-letter queue is empty.');
        return 0;
      }
      io.out('messageId\treceiveCount\toperationId');
      for (const m of messages) io.out(`${m.messageId}\t${String(m.receiveCount)}\t${m.operationId ?? '-'}`);
      return 0;
    }
    if (!yes) {
      io.err(
        command === 'redrive'
          ? 'redrive would move every message from the dead-letter queue back to the operations queue. Run again with --yes.'
          : 'purge would delete every message in the dead-letter queue. Run again with --yes.',
      );
      return 2;
    }
    if (command === 'redrive') {
      io.out(`Moved ${String(await admin.redriveAll())} message(s) back to the operations queue.`);
    } else {
      await admin.purge();
      io.out('Purged the dead-letter queue.');
    }
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : 'The queue command failed.');
    return 1;
  }
}

async function main(): Promise<void> {
  let config;
  try {
    // ScriptConfig has no queue settings, so the script reads the worker configuration.
    config = loadConfig('worker');
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid configuration'}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = await runQueueDlq(process.argv.slice(2), config.queue, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
