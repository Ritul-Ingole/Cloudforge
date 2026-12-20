'use client';

import { formatUsd } from '../../lib/plan-document';
import type { PlanCost } from '../../lib/plan-document';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { CostBadge } from './CostBadge';

const money = (value: string | null) => (value === null ? 'Unknown' : formatUsd(value));

/**
 * The cost lines of a plan with a "verified" flag per line (a price from the pricing table, or an assumption),
 * the assumptions, and the total for the TTL. A missing price reads "Unknown", never $0.
 */
export function CostTable({ cost, ttlHours }: { cost: PlanCost | null; ttlHours: number | null }) {
  if (cost === null) return <p className="text-text-muted">Cost is not available for this plan.</p>;
  return (
    <div className="flex flex-col gap-3">
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Per hour:</span>
        <CostBadge cost={cost} />
        {ttlHours === null ? null : (
          <>
            <span className="font-medium">Total for {String(ttlHours)} h:</span>
            <span>{money(cost.totalUsd)}</span>
          </>
        )}
        {cost.oneTimeUsd === null || cost.oneTimeUsd === '0' ? null : (
          <>
            <span className="font-medium">One-time:</span>
            <span>{formatUsd(cost.oneTimeUsd)}</span>
          </>
        )}
      </p>
      {cost.lineItems.length === 0 ? (
        <p className="text-text-muted">No billable line items.</p>
      ) : (
        <Table caption="Cost line items">
          <TableHead>
            <Th>Resource</Th>
            <Th>Dimension</Th>
            <Th>Quantity</Th>
            <Th>Rate</Th>
            <Th>Per hour</Th>
            <Th>Price source</Th>
          </TableHead>
          <tbody>
            {cost.lineItems.map((item, index) => (
              <Tr key={`${item.resource}-${item.dimension}-${String(index)}`}>
                <th scope="row" className="px-3 py-2 text-left font-mono text-sm font-medium">
                  {item.resource}
                </th>
                <Td>{item.dimension}</Td>
                <Td>{`${item.quantity} ${item.unit}`.trim()}</Td>
                <Td>{money(item.rateUsd)}</Td>
                <Td>{money(item.hourlyUsd)}</Td>
                <Td>{item.verified ? 'Verified price' : 'Not verified (assumed)'}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}
      {cost.assumptions.length === 0 ? null : (
        <div>
          <h3 className="font-semibold">Assumptions</h3>
          <ul className="list-disc pl-5">
            {cost.assumptions.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}
      {cost.pricingVersion === null ? null : (
        <p className="text-sm text-text-muted">Pricing version {cost.pricingVersion}</p>
      )}
    </div>
  );
}
