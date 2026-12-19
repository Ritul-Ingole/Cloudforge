import type { AnalysisDto, ComponentOverridesDto } from '@cloudforge/contracts';
import { ANALYSIS_STATUSES } from '@cloudforge/contracts';
import type { AnalysisView, OverridesView } from '@cloudforge/application';

/** `result` is the effective result (overrides applied on read). */
export function toAnalysisDto(view: AnalysisView): AnalysisDto {
  const { row } = view;
  const status = ANALYSIS_STATUSES.find((s) => s === row.status) ?? 'failed';
  return {
    id: row.id,
    projectId: row.projectId,
    status,
    commitSha: row.snapshot.commitSha,
    refName: row.snapshot.refName,
    analyzerVersion: row.analyzerVersion,
    result: view.effective,
    errorCode: row.errorCode,
    operationId: row.operationId,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export function toOverridesDto(view: OverridesView): ComponentOverridesDto {
  return {
    version: view.version,
    overrides: view.overrides,
    updatedAt: view.updatedAt?.toISOString() ?? null,
  };
}
