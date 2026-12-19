import { fail, pass, skip } from '../rule-helpers.js';
import type { ExecutionRule } from '../execution-rules.js';
import { nameList } from './x-helpers.js';

const INGRESS_TYPE = 'aws_vpc_security_group_ingress_rule';
const PUBLIC = ['0.0.0.0/0', '::/0'];

export const xIngressCidrs: ExecutionRule = {
  id: 'X-INGRESS-CIDRS',
  evaluate({ kind, targetConfig, summary }) {
    if (kind !== 'aws' || targetConfig.kind !== 'aws') return skip('the target is not aws.');
    const bad: string[] = [];
    for (const change of summary.changes) {
      if (change.type !== INGRESS_TYPE || change.actions === 'delete') continue;
      for (const key of ['cidr_ipv4', 'cidr_ipv6']) {
        const cidr = change.keyAttributes[key];
        if (typeof cidr !== 'string') continue;
        const allowed = PUBLIC.includes(cidr)
          ? targetConfig.allowPublicInternet
          : targetConfig.ingressCidrs.includes(cidr);
        if (!allowed) bad.push(change.address);
      }
    }
    return bad.length === 0
      ? pass()
      : fail(`Ingress rules open to CIDRs the target does not allow: ${nameList(bad)}.`);
  },
};
