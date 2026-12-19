'use client';

export type ListedIssue = {
  key: string;
  severity: 'error' | 'warning';
  code: string;
  message: string;
  line: number;
  column: number;
};

/**
 * The issues panel (S-09). Each issue is a button that moves the editor cursor to its place. The
 * `role="alert"` line is announced whenever the error count changes.
 */
export function IssueList({
  issues,
  onSelect,
  checking,
}: {
  issues: ListedIssue[];
  onSelect: (issue: ListedIssue) => void;
  checking: boolean;
}) {
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  const warnings = issues.length - errors;
  return (
    <section aria-labelledby="issues-heading" className="flex flex-col gap-3">
      <h2 id="issues-heading" className="text-lg font-semibold">
        Issues ({String(issues.length)})
      </h2>
      <p role="alert" className={errors > 0 ? 'text-danger' : 'sr-only'}>
        {errors > 0 ? `${String(errors)} ${errors === 1 ? 'error' : 'errors'} in the spec.` : ''}
      </p>
      {issues.length === 0 ? (
        <p className="text-text-muted">{checking ? 'Checking the spec…' : 'No issues found.'}</p>
      ) : (
        <>
          <p className="text-sm text-text-muted">
            {String(errors)} {errors === 1 ? 'error' : 'errors'}, {String(warnings)}{' '}
            {warnings === 1 ? 'warning' : 'warnings'}.{checking ? ' Checking with the server…' : ''}
          </p>
          <ul className="flex flex-col gap-2">
            {issues.map((issue) => (
              <li key={issue.key}>
                <button
                  type="button"
                  className="w-full rounded-md border border-border bg-surface p-2 text-left hover:bg-surface-2"
                  onClick={() => {
                    onSelect(issue);
                  }}
                >
                  <span
                    className={
                      issue.severity === 'error' ? 'font-semibold text-danger' : 'font-semibold text-warning'
                    }
                  >
                    {issue.severity === 'error' ? 'Error' : 'Warning'}
                  </span>{' '}
                  <span className="text-text-muted">
                    line {String(issue.line)}, column {String(issue.column)}
                  </span>
                  <span className="block">{issue.message}</span>
                  <code className="font-mono text-sm text-text-muted">{issue.code}</code>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
