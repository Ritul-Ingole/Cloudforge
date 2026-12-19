import type { Confidence } from '@cloudforge/contracts';
import { CircleCheck, CircleHelp, TriangleAlert } from 'lucide-react';
import { Badge } from '../ui/badge';

const CONFIDENCE = {
  high: { label: 'High confidence', variant: 'success', Icon: CircleCheck },
  medium: { label: 'Medium confidence', variant: 'warning', Icon: TriangleAlert },
  low: { label: 'Low confidence', variant: 'danger', Icon: CircleHelp },
} as const;

/** How sure the analyzer is about a fact: always icon plus text. It is shown, not hidden. */
export function ConfidenceChip({ confidence }: { confidence: Confidence }) {
  const { label, variant, Icon } = CONFIDENCE[confidence];
  return (
    <Badge variant={variant}>
      <Icon aria-hidden="true" className="size-3" />
      {label}
    </Badge>
  );
}

export function confidenceLabel(confidence: Confidence): string {
  return CONFIDENCE[confidence].label;
}
