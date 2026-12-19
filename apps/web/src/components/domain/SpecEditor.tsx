'use client';

import { yaml } from '@codemirror/lang-yaml';
import { lintGutter, setDiagnostics } from '@codemirror/lint';
import type { Diagnostic } from '@codemirror/lint';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { useEffect, useMemo, useState } from 'react';
import type { RefObject } from 'react';

export type EditorMarker = { offset: number; severity: 'error' | 'warning'; message: string };

const THEME = EditorView.theme({
  '&': { backgroundColor: 'var(--color-surface)', color: 'var(--color-text)', fontSize: '14px' },
  '.cm-content': { caretColor: 'var(--color-text)', fontFamily: 'var(--font-mono, ui-monospace, monospace)' },
  '.cm-gutters': {
    backgroundColor: 'var(--color-surface-2)',
    color: 'var(--color-text-muted)',
    borderRight: '1px solid var(--color-border)',
  },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--color-surface-2)' },
  '&.cm-focused': { outline: '2px solid var(--color-accent)' },
});

/**
 * The YAML editor (S-09). `viewRef` gives the page the live `EditorView`, so it can move the cursor
 * for an issue and apply form edits as small text changes (the cursor and undo history survive).
 * Markers feed the lint gutter. Tab is not bound, so keyboard focus is never trapped.
 */
export function SpecEditor({
  value,
  onChange,
  markers,
  viewRef,
  readOnly,
  editable = true,
}: {
  value: string;
  onChange: (value: string) => void;
  markers: EditorMarker[];
  viewRef: RefObject<EditorView | null>;
  /** The cursor moves but nothing can be typed (viewers). */
  readOnly: boolean;
  /** False for an old revision: the text is only displayed. */
  editable?: boolean;
}) {
  const [view, setView] = useState<EditorView | null>(null);
  const extensions = useMemo(
    () => [
      yaml(),
      lintGutter(),
      THEME,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        'aria-label': 'Spec YAML',
        ...(editable ? {} : { tabindex: '0', 'aria-readonly': 'true' }),
      }),
    ],
    [editable],
  );

  useEffect(
    () => () => {
      viewRef.current = null;
    },
    [viewRef],
  );

  useEffect(() => {
    if (view === null) return;
    const length = view.state.doc.length;
    const diagnostics: Diagnostic[] = markers.map((marker) => {
      const from = Math.min(Math.max(marker.offset, 0), length);
      const lineEnd = view.state.doc.lineAt(from).to;
      return {
        from,
        to: Math.min(Math.max(lineEnd, from + 1), length),
        severity: marker.severity,
        message: marker.message,
      };
    });
    view.dispatch(setDiagnostics(view.state, diagnostics));
  }, [view, markers, value]);

  return (
    <div className="overflow-hidden rounded-md border border-border">
      <CodeMirror
        value={value}
        height="520px"
        theme="none"
        extensions={extensions}
        editable={editable}
        readOnly={readOnly}
        indentWithTab={false}
        basicSetup={{ autocompletion: false, foldGutter: false, searchKeymap: false }}
        onChange={onChange}
        onCreateEditor={(created) => {
          viewRef.current = created;
          setView(created);
        }}
      />
    </div>
  );
}
