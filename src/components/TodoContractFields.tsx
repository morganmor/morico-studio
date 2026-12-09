import { Fragment, type ReactNode } from 'react';
import { normalizeFilePathForMatch, normalizeTodoContract, type TodoContract } from '../../shared/todoContract';
import { Check } from './icons';
import { cx } from './ui';

export function renderPathWithBreaks(text: string): ReactNode {
  const parts = text.split(/([\\/])/);
  if (parts.length <= 1) return text;
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {part === '/' || part === '\\' ? <wbr /> : null}
    </Fragment>
  ));
}

export interface TodoContractDraft {
  expectedFile: string;
  minLines: string;
  maxLines: string;
}

export function contractToDraft(contract?: TodoContract | null): TodoContractDraft {
  return {
    expectedFile: contract?.expectedFile ?? '',
    minLines: contract?.minLines != null ? String(contract.minLines) : '',
    maxLines: contract?.maxLines != null ? String(contract.maxLines) : '',
  };
}

export function parseContractDraft(
  draft: TodoContractDraft,
): { ok: true; contract: TodoContract } | { ok: false; error: string } {
  try {
    const contract = normalizeTodoContract({
      expectedFile: draft.expectedFile,
      minLines: draft.minLines.trim() === '' ? null : draft.minLines,
      maxLines: draft.maxLines.trim() === '' ? null : draft.maxLines,
    });
    if (!contract) {
      return { ok: false, error: 'Expected file name is required.' };
    }
    return { ok: true, contract };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Invalid contract specification.',
    };
  }
}

interface TodoContractFieldsProps {
  draft: TodoContractDraft;
  onChange: (next: TodoContractDraft) => void;
  idPrefix: string;
  error?: string | null;
  quickActions?: {
    submittedFile: string;
    submittedBasename: string;
    actualLines: number;
  };
  compact?: boolean;
}

export function TodoContractFields({
  draft,
  onChange,
  idPrefix,
  error,
  quickActions,
  compact = false,
}: TodoContractFieldsProps) {
  const fontSize = compact ? 12 : 12.5;
  const labelStyle = {
    display: 'block',
    fontSize: 11,
    fontWeight: 500,
    color: 'var(--muted)',
    marginBottom: 4,
  } as const;

  const normalizedDraftFile = normalizeFilePathForMatch(draft.expectedFile);
  const pathMatched = Boolean(
    quickActions && normalizedDraftFile === normalizeFilePathForMatch(quickActions.submittedFile),
  );
  const basenameMatched = Boolean(
    quickActions && normalizedDraftFile === normalizeFilePathForMatch(quickActions.submittedBasename),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 8 : 10, minWidth: 0 }}>
      <div style={{ minWidth: 0 }}>
        <label htmlFor={`${idPrefix}-file`} style={labelStyle}>
          Expected File Name / Path *
        </label>
        <input
          id={`${idPrefix}-file`}
          type="text"
          value={draft.expectedFile}
          onChange={(event) => onChange({ ...draft, expectedFile: event.target.value })}
          placeholder="e.g. living_entity.rs or src/entity/living_entity.rs"
          className="field"
          style={{ width: '100%', minWidth: 0, fontSize, fontFamily: 'var(--f-mono)' }}
        />
        {quickActions ? (
          <div className="tc-quick-list">
            <button
              type="button"
              className={cx('tc-quick-btn', pathMatched && 'on')}
              onClick={() => onChange({ ...draft, expectedFile: quickActions.submittedFile })}
              title={quickActions.submittedFile}
            >
              <span className="tc-quick-k">Use path</span>
              <span className="tc-quick-v">{renderPathWithBreaks(quickActions.submittedFile)}</span>
              {pathMatched ? (
                <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))', marginTop: 1 }} aria-hidden="true" />
              ) : null}
            </button>
            {quickActions.submittedBasename !== quickActions.submittedFile ? (
              <button
                type="button"
                className={cx('tc-quick-btn', basenameMatched && 'on')}
                onClick={() => onChange({ ...draft, expectedFile: quickActions.submittedBasename })}
                title={quickActions.submittedBasename}
              >
                <span className="tc-quick-k">Use name</span>
                <span className="tc-quick-v">{renderPathWithBreaks(quickActions.submittedBasename)}</span>
                {basenameMatched ? (
                  <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-accent))', marginTop: 1 }} aria-hidden="true" />
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <label htmlFor={`${idPrefix}-min`} style={labelStyle}>
            Minimum Code Lines (optional)
          </label>
          <input
            id={`${idPrefix}-min`}
            type="number"
            min={0}
            step={1}
            value={draft.minLines}
            onChange={(event) => onChange({ ...draft, minLines: event.target.value })}
            placeholder="No minimum"
            className="field"
            style={{ width: '100%', minWidth: 0, fontSize }}
          />
        </div>
        <div style={{ minWidth: 0 }}>
          <label htmlFor={`${idPrefix}-max`} style={labelStyle}>
            Maximum Code Lines (optional)
          </label>
          <input
            id={`${idPrefix}-max`}
            type="number"
            min={0}
            step={1}
            value={draft.maxLines}
            onChange={(event) => onChange({ ...draft, maxLines: event.target.value })}
            placeholder="No maximum"
            className="field"
            style={{ width: '100%', minWidth: 0, fontSize }}
          />
        </div>
      </div>

      {quickActions ? (
        <button
          type="button"
          className="tc-quick-btn"
          onClick={() => {
            const currentMin = draft.minLines.trim() ? Number(draft.minLines) : null;
            const currentMax = draft.maxLines.trim() ? Number(draft.maxLines) : null;
            onChange({
              expectedFile: quickActions.submittedFile,
              minLines:
                currentMin !== null && Number.isFinite(currentMin) && currentMin > quickActions.actualLines
                  ? String(quickActions.actualLines)
                  : draft.minLines,
              maxLines:
                currentMax !== null && Number.isFinite(currentMax) && currentMax < quickActions.actualLines
                  ? String(quickActions.actualLines)
                  : draft.maxLines,
            });
          }}
        >
          <span className="tc-quick-k">Fit contract</span>
          <span className="tc-quick-v" style={{ fontFamily: 'var(--f)' }}>
            Match path &amp; clamp bounds to submitted file ({quickActions.actualLines} code lines)
          </span>
        </button>
      ) : null}

      {error ? (
        <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
