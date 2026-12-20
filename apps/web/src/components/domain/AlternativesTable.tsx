'use client';

import type { Candidate } from '../../lib/plan-document';
import { Button } from '../ui/button';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { CostBadge } from './CostBadge';

function seconds(value: number | null): string {
  if (value === null) return 'Not available';
  return value < 60 ? `${String(value)} s` : `${String(Math.round(value / 60))} min`;
}

/**
 * The selected plan next to the other profiles the compiler tried: profile, feasible, cost per hour, estimated
 * ready time, isolation and parity ("unknown" when the compiler has no value). The selected row says "Selected" in text.
 * "Re-plan with this profile" asks the page to create a new plan.
 */
export function AlternativesTable({
  selected,
  alternatives,
  onReplan,
  replanDisabledReason,
  pendingProfile,
}: {
  selected: Candidate | null;
  alternatives: Candidate[];
  onReplan: ((profile: string) => void) | null;
  replanDisabledReason: string | null;
  pendingProfile: string | null;
}) {
  const rows = [
    ...(selected === null ? [] : [{ candidate: selected, isSelected: true }]),
    ...alternatives.map((candidate) => ({ candidate, isSelected: false })),
  ];
  if (rows.length === 0) return <p className="text-text-muted">No alternatives are available.</p>;
  return (
    <div className="flex flex-col gap-2">
      <Table caption="Planning profiles compared">
        <TableHead>
          <Th>Profile</Th>
          <Th>Feasible</Th>
          <Th>Cost per hour</Th>
          <Th>Estimated ready time</Th>
          <Th>Isolation</Th>
          <Th>Parity</Th>
          <Th>
            <span className="sr-only">Action</span>
          </Th>
        </TableHead>
        <tbody>
          {rows.map(({ candidate, isSelected }) => (
            <Tr
              key={candidate.profile}
              data-selected={isSelected}
              className={isSelected ? 'bg-surface-2' : ''}
            >
              <th scope="row" className="px-3 py-2 text-left font-medium">
                {candidate.profile}
                {isSelected ? (
                  <span className="ml-2 rounded border border-accent px-1 text-xs">Selected</span>
                ) : null}
              </th>
              <Td>
                {candidate.feasible ? 'Yes' : 'No'}
                {candidate.infeasibleReasons.length === 0 ? null : (
                  <span className="block text-sm text-text-muted">
                    {candidate.infeasibleReasons.join(' ')}
                  </span>
                )}
              </Td>
              <Td>
                <CostBadge
                  cost={
                    candidate.cost === null
                      ? null
                      : {
                          status: candidate.cost.status,
                          hourlyUsd: candidate.scores.costPerHourUsd ?? candidate.cost.hourlyUsd,
                        }
                  }
                />
              </Td>
              <Td>{seconds(candidate.scores.estimatedReadySeconds)}</Td>
              <Td>
                {candidate.scores.isolation === null ? 'Not available' : String(candidate.scores.isolation)}
              </Td>
              <Td>{candidate.scores.parity === null ? 'Unknown' : String(candidate.scores.parity)}</Td>
              <Td>
                {isSelected || onReplan === null ? null : (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!candidate.feasible || replanDisabledReason !== null || pendingProfile !== null}
                    aria-label={`Re-plan with the ${candidate.profile} profile`}
                    onClick={() => {
                      onReplan(candidate.profile);
                    }}
                  >
                    {pendingProfile === candidate.profile ? 'Planning…' : 'Re-plan with this profile'}
                  </Button>
                )}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {replanDisabledReason === null ? null : (
        <p className="text-sm text-text-muted">{replanDisabledReason}</p>
      )}
    </div>
  );
}
