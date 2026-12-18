import type { TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import type { Candidate } from './document.js';
import { list } from './policy/messages.js';
import { compareUtf8 } from './stages/resolve.js';

export type Explanation = { subject: string; code: string; text: string };

const ENV = 'environment';

/**
 * Explanations of the selected candidate, from the templates of COMPILER section 8. A candidate that could
 * not be built (`built: false`) only gets `order`. Sorted by (subject, code). The texts are part of the
 * plan digest, so a change needs a `COMPILER_VERSION` bump.
 */
export function explain(args: {
  spec: NormalizedSpec;
  targetKind: TargetKind;
  selected: Candidate;
  built: boolean;
  order: string[];
}): Explanation[] {
  const { spec, targetKind, selected, built, order } = args;
  const out: Explanation[] = [
    { subject: ENV, code: 'order', text: `Deploy order: ${order.join(' → ')} (dependencies first).` },
  ];
  if (!built) return sortExplanations(out);

  const prefix = selected.ir.naming.prefix;
  for (const c of spec.components) {
    const size = Object.hasOwn(selected.resolvedSizes, c.name) ? selected.resolvedSizes[c.name] : undefined;
    if (c.size === 'auto' && size !== undefined) {
      out.push({
        subject: c.name,
        code: 'size.auto',
        text: `${c.name}: size auto → ${size} (profile ${selected.profile}).`,
      });
    }
    if (c.type === 'postgres' && c.expose === 'internal') {
      out.push({
        subject: c.name,
        code: 'isolation.db',
        text: `${c.name} is reachable only inside the environment (not published).`,
      });
    }
  }

  const publicNames = list(spec.components.filter((c) => c.expose === 'public').map((c) => c.name));
  const publicCount = spec.components.filter((c) => c.expose === 'public').length;
  out.push({
    subject: ENV,
    code: 'isolation.network',
    text: networkText(targetKind, prefix, publicNames, publicCount),
  });

  if (targetKind !== 'aws' && selected.cost.status === 'exact') {
    out.push({ subject: ENV, code: 'cost.local', text: 'Local targets incur no cloud charges.' });
  }
  if (targetKind === 'aws') {
    if (selected.cost.status === 'provisional') {
      out.push({
        subject: ENV,
        code: 'cost.provisional',
        text: `Some AWS rates are provisional (not verified for ${spec.region ?? '(none)'}).`,
      });
    }
    if (selected.aws?.capacityProvider === 'FARGATE_SPOT') {
      out.push({
        subject: ENV,
        code: 'aws.spot',
        text: 'Fargate Spot is cheaper but AWS may stop the task with a 2-minute warning.',
      });
    }
    if (spec.ttlHours > 8) {
      out.push({
        subject: ENV,
        code: 'aws.ttl',
        text: `AWS previews cost money while running; this TTL is ${String(spec.ttlHours)} h — consider 8 h or less.`,
      });
    }
  }
  return sortExplanations(out);
}

function networkText(kind: TargetKind, prefix: string, names: string, count: number): string {
  if (kind === 'simulated') {
    return `All components run in the simulated environment ${prefix}; no real ports are opened.`;
  }
  if (kind === 'aws') {
    const head = `All components run in one Fargate task of environment ${prefix}; `;
    return count === 0
      ? `${head}no port is public.`
      : `${head}public ports accept only the CIDRs allowed by the target.`;
  }
  const head = `All components run on network ${prefix}; `;
  if (count === 0) return `${head}no component publishes a port.`;
  return count === 1
    ? `${head}only ${names} publishes a port, on 127.0.0.1.`
    : `${head}only ${names} publish ports, on 127.0.0.1.`;
}

function sortExplanations(items: Explanation[]): Explanation[] {
  return items.sort((a, b) => compareUtf8(a.subject, b.subject) || compareUtf8(a.code, b.code));
}
