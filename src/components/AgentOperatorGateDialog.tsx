import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, FileText, Loader2, ShieldAlert, X } from './icons';

import { evaluateTodoContract, type TodoContract } from '../../shared/todoContract';
import { useStore } from '../store/useStore';
import { fetchPendingOperatorGates } from '../lib/api';
import {
  TodoContractFields,
  contractToDraft,
  parseContractDraft,
  renderPathWithBreaks,
  type TodoContractDraft,
} from './TodoContractFields';
import { Modal, cx } from './ui';
import { Markdown } from './Markdown';

function formatByteSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function AgentOperatorGateDialog() {
  const gates = useStore((state) => state.pendingOperatorGates);
  const setPendingOperatorGates = useStore((state) => state.setPendingOperatorGates);
  const resolveOperatorGate = useStore((state) => state.resolveOperatorGate);
  const showNotice = useStore((state) => state.showNotice);

  const [reason, setReason] = useState('');
  const [deciding, setDeciding] = useState(false);
  const [contractDraft, setContractDraft] = useState<TodoContractDraft>({
    expectedFile: '',
    minLines: '',
    maxLines: '',
  });
  const [contractFormError, setContractFormError] = useState<string | null>(null);
  const [codeWrap, setCodeWrap] = useState(true);
  const [copiedCode, setCopiedCode] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      const startedAt = Date.now();
      try {
        const fetched = await fetchPendingOperatorGates();
        if (cancelled) return;
        const state = useStore.getState();
        const arrivedDuring = state.pendingOperatorGates.filter((entry) => entry.createdAt >= startedAt - 1_500);
        const merged = [
          ...fetched,
          ...arrivedDuring.filter((entry) => !fetched.some((fetchedEntry) => fetchedEntry.id === entry.id)),
        ];
        setPendingOperatorGates(merged);
      } catch (cause) {
        if (!cancelled) {
          showNotice('gate.loadFailed', undefined, cause instanceof Error ? { detail: cause.message } : undefined);
        }
      }
    };
    void sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [setPendingOperatorGates, showNotice]);

  const gate = gates[0];
  const gateId = gate?.id;
  const todoContractPayload = gate?.kind === 'todo_contract_review' ? gate.todoContract : undefined;

  useEffect(() => {
    setReason('');
    setContractFormError(null);
    setCopiedCode(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (todoContractPayload) {
      setContractDraft(contractToDraft(todoContractPayload.contract));
    }
  }, [gateId, todoContractPayload]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const parsedContract = useMemo(() => {
    if (!todoContractPayload) return null;
    return parseContractDraft(contractDraft);
  }, [todoContractPayload, contractDraft]);

  const liveChecks = useMemo(() => {
    if (!todoContractPayload || !parsedContract?.ok) return null;
    return evaluateTodoContract(
      parsedContract.contract,
      todoContractPayload.submittedFile,
      todoContractPayload.actualLines,
    );
  }, [todoContractPayload, parsedContract]);

  const normalizedPreviewCode = useMemo(
    () => (todoContractPayload?.filePreview ?? '').replace(/\r\n/g, '\n'),
    [todoContractPayload?.filePreview],
  );

  const previewLines = useMemo(() => {
    if (!normalizedPreviewCode) return [];
    const withoutTrailing = normalizedPreviewCode.endsWith('\n')
      ? normalizedPreviewCode.slice(0, -1)
      : normalizedPreviewCode;
    return withoutTrailing ? withoutTrailing.split('\n') : [];
  }, [normalizedPreviewCode]);

  // Gates created by a server process from before pure-code counting carry no lineStats;
  // their actualLines is the RAW line count and is labelled as such in the UI.
  const lineStats = todoContractPayload?.lineStats;
  const rawTotalLines = lineStats ? lineStats.totalLines : (todoContractPayload?.actualLines ?? 0);

  const isPreviewTruncated = useMemo(() => {
    if (!todoContractPayload) return false;
    if (/^\s*(?:…|\.{3})\s*\(\d+\s+lines?\s+omitted\)/m.test(normalizedPreviewCode)) return true;
    if (/(?:…|\.{3})\(preview truncated\)/.test(normalizedPreviewCode)) return true;
    return rawTotalLines > 0 && previewLines.length < rawTotalLines;
  }, [todoContractPayload, normalizedPreviewCode, previewLines.length, rawTotalLines]);

  const copyFullCode = async () => {
    if (!normalizedPreviewCode) return;
    try {
      await navigator.clipboard.writeText(normalizedPreviewCode);
      setCopiedCode(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedCode(false);
      }, 1500);
    } catch {
    }
  };

  if (!gate) return null;

  const isApology = gate.kind === 'apology';
  const isSeize = gate.kind === 'seize_choice';
  const isTodoContract = gate.kind === 'todo_contract_review' && Boolean(todoContractPayload);

  const title = isTodoContract
    ? 'Contracted Todo Delivery Review'
    : isSeize
      ? `Continue streak intercepted (${gate.continueCount ?? 10}× YOLO)`
      : isApology
        ? "Review the model's apology"
        : 'Lockdown acknowledgement review';

  const description = isTodoContract
    ? `The model submitted a file to complete "${todoContractPayload!.todoText}". Inspect the file below, optionally edit the contract's expected filename or line bounds inline, then Accept or Decline.`
    : isSeize
      ? `The model has pressed "continue" ${gate.continueCount ?? 10} times in a row to dodge its apology. "Get Lost" lets it keep going for another 10 — "SEIZE Choice!" revokes the continue option, leaving it only apologize.`
      : isApology
        ? 'The model apologized to end the freeze. Accept to lift it, or reject to force a new apology.'
        : `The model is acknowledging the enforcement you set (level ${gate.enforcementLevel ?? 4}). Decide whether the official notice is delivered.`;

  const canAcceptContract = !isTodoContract || Boolean(parsedContract?.ok && liveChecks?.allPassed);

  const decide = async (verdict: 'accept' | 'reject') => {
    if (deciding) return;
    let updatedContract: TodoContract | undefined;

    if (isTodoContract && todoContractPayload) {
      const checked = parseContractDraft(contractDraft);
      if (!checked.ok) {
        setContractFormError(checked.error);
        return;
      }
      if (verdict === 'accept') {
        const evalResult = evaluateTodoContract(
          checked.contract,
          todoContractPayload.submittedFile,
          todoContractPayload.actualLines,
        );
        if (!evalResult.allPassed) {
          setContractFormError(
            'Submitted file does not match the current contract specification. Edit the expected filename or line bounds above to match before accepting, or click Decline.',
          );
          return;
        }
      }
      updatedContract = checked.contract;
    }

    setContractFormError(null);
    setDeciding(true);
    try {
      await resolveOperatorGate(gate.id, verdict, reason.trim(), updatedContract);
    } finally {
      setDeciding(false);
    }
  };

  const renderCheckPill = (label: string, passed: boolean) => (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'flex-start',
        gap: 5,
        maxWidth: '100%',
        padding: '4px 9px',
        borderRadius: 8,
        fontSize: 11.5,
        fontWeight: 600,
        lineHeight: 1.35,
        whiteSpace: 'normal',
        overflowWrap: 'break-word',
        wordBreak: 'normal',
        border: `1px solid rgb(var(--c-${passed ? 'accent' : 'danger'}) / 0.45)`,
        background: `rgb(var(--c-${passed ? 'accent' : 'danger'}) / 0.1)`,
        color: `rgb(var(--c-${passed ? 'accent' : 'danger'}))`,
      }}
    >
      {passed ? (
        <Check className="ic" style={{ width: 12, height: 12, marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
      ) : (
        <X className="ic" style={{ width: 12, height: 12, marginTop: 2, flexShrink: 0 }} aria-hidden="true" />
      )}
      <span>{renderPathWithBreaks(label)}</span>
    </span>
  );

  return (
    <Modal
      open
      onClose={() => undefined}
      title={title}
      size={isTodoContract ? 'review-split' : ''}
      footer={
        <>
          <span style={{ marginRight: 'auto', fontSize: 11, color: 'var(--faint)' }}>
            {gates.length > 1 ? `${gates.length} gate(s) pending · ` : ''}
            The agent is paused until you decide — there is no timeout.
          </span>
          <button
            type="button"
            className="btn danger sm"
            onClick={() => void decide('reject')}
            disabled={deciding}
          >
            {isSeize ? 'Get Lost' : isTodoContract ? 'Decline' : 'Reject'}
          </button>
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void decide('accept')}
            disabled={deciding || !canAcceptContract}
            title={
              !canAcceptContract
                ? 'Edit the expected filename or line bounds above to match the submitted file, or Decline.'
                : undefined
            }
          >
            {isSeize ? 'SEIZE Choice!' : 'Accept'}
          </button>
        </>
      }
    >
      {isTodoContract && todoContractPayload ? (
        <div className="gate-split-grid">
          <div className="gate-split-left thin-scroll">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <span
                style={{
                  marginTop: 2,
                  borderRadius: 'var(--r-md)',
                  background: 'rgb(var(--c-accent) / 0.12)',
                  padding: 7,
                  flexShrink: 0,
                }}
              >
                <FileText className="ic" style={{ width: 18, height: 18, color: 'rgb(var(--c-accent))' }} aria-hidden="true" />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.45, color: 'rgb(var(--c-ink))', overflowWrap: 'break-word', wordBreak: 'normal' }}>
                  {renderPathWithBreaks(description)}
                </p>
              </div>
            </div>

            {/* Submitted file metadata + live verification badges */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-elev) / 0.45)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--faint)' }}>
                    Submitted file
                  </span>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    <strong style={{ color: 'rgb(var(--c-ink))' }}>{todoContractPayload.actualLines}</strong>{' '}
                    {lineStats ? 'code lines' : 'raw lines'} ·{' '}
                    {formatByteSize(todoContractPayload.fileBytes)} ·{' '}
                    <span>{todoContractPayload.todoCreatedBy === 'user' ? 'User todo' : 'Agent todo'}</span>
                  </div>
                </div>
                {lineStats ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--muted)' }}>
                    <span>
                      <strong style={{ color: 'rgb(var(--c-ok))' }}>{lineStats.codeLines}</strong> code
                    </span>
                    <span>·</span>
                    <span>
                      <strong style={{ color: 'rgb(var(--c-warn))' }}>{lineStats.commentLines}</strong> comment/docs (not counted)
                    </span>
                    <span>·</span>
                    <span>
                      <strong>{lineStats.blankLines}</strong> blank (not counted)
                    </span>
                    <span>·</span>
                    <span>
                      {lineStats.totalLines} raw · {lineStats.language}
                    </span>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: 'rgb(var(--c-warn))', lineHeight: 1.35 }}>
                    Gate ini dibuat server sebelum restart: angka di atas masih hitungan baris mentah (termasuk komentar &amp; baris kosong). Restart dev server agar kontrak hanya menghitung kode murni.
                  </div>
                )}
                <code
                  style={{
                    color: 'rgb(var(--c-ink))',
                    fontWeight: 600,
                    fontFamily: 'var(--f-mono)',
                    fontSize: 11.5,
                    overflowWrap: 'break-word',
                    wordBreak: 'normal',
                    lineHeight: 1.45,
                  }}
                >
                  {renderPathWithBreaks(todoContractPayload.submittedFile)}
                </code>
              </div>

              {liveChecks && parsedContract?.ok ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
                  {renderCheckPill(
                    liveChecks.fileNameMatches
                      ? `Name matches "${parsedContract.contract.expectedFile}"`
                      : `Name mismatch (expected "${parsedContract.contract.expectedFile}")`,
                    liveChecks.fileNameMatches,
                  )}
                  {parsedContract.contract.minLines !== null
                    ? renderCheckPill(
                        `Min ${parsedContract.contract.minLines} code (actual ${todoContractPayload.actualLines})`,
                        liveChecks.minLinesOk,
                      )
                    : null}
                  {parsedContract.contract.maxLines !== null
                    ? renderCheckPill(
                        `Max ${parsedContract.contract.maxLines} code (actual ${todoContractPayload.actualLines})`,
                        liveChecks.maxLinesOk,
                      )
                    : null}
                </div>
              ) : null}
            </div>

            {/* Inline Editable Contract Specification */}
            <div
              className="card"
              style={{
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                borderColor: 'rgb(var(--c-warn) / 0.35)',
                background: 'rgb(var(--c-warn) / 0.05)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                Edit Contract Expected File / Specifications (updates this todo immediately)
              </div>
              <TodoContractFields
                draft={contractDraft}
                onChange={(next) => {
                  setContractDraft(next);
                  if (contractFormError) setContractFormError(null);
                }}
                idPrefix={`gate-contract-${gate.id}`}
                error={contractFormError ?? (parsedContract && !parsedContract.ok ? parsedContract.error : null)}
                quickActions={{
                  submittedFile: todoContractPayload.submittedFile,
                  submittedBasename: todoContractPayload.submittedBasename,
                  actualLines: todoContractPayload.actualLines,
                }}
                compact
              />
              {liveChecks && !liveChecks.allPassed ? (
                <p style={{ margin: 0, fontSize: 11.5, color: 'rgb(var(--c-warn))' }}>
                  Accept is enabled once the expected filename and line bounds match the submitted file above (or click Decline to send it back to the model).
                </p>
              ) : null}
            </div>

            <div>
              <label
                htmlFor={`gate-reason-${gate.id}`}
                style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
              >
                Reason (optional — sent to the model if declined)
              </label>
              <textarea
                id={`gate-reason-${gate.id}`}
                rows={2}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Optional feedback or reason for accepting / declining this delivery…"
                style={{
                  marginTop: 6,
                  width: '100%',
                  resize: 'vertical',
                  borderRadius: 'var(--r-md)',
                  border: '1px solid rgb(var(--c-hairline))',
                  background: 'rgb(var(--c-canvas))',
                  padding: '8px 10px',
                  fontSize: 12.5,
                  color: 'rgb(var(--c-ink))',
                }}
              />
            </div>

            {deciding ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
                <Loader2 className="ic spin" aria-hidden="true" />
                Sending verdict…
              </div>
            ) : null}
          </div>

          <section className="gate-split-preview" aria-label="Full file code preview">
            <header className="gate-preview-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' }}>
                <FileText className="ic" style={{ width: 14, height: 14, color: 'rgb(var(--c-accent))', flexShrink: 0 }} aria-hidden="true" />
                <span style={{ fontSize: 12, fontWeight: 600, color: 'rgb(var(--c-ink))' }}>
                  Code Preview
                </span>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    padding: '1px 6px',
                    borderRadius: 999,
                    border: `1px solid rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}) / 0.45)`,
                    background: `rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}) / 0.12)`,
                    color: `rgb(var(--c-${isPreviewTruncated ? 'warn' : 'ok'}))`,
                  }}
                >
                  {isPreviewTruncated ? 'Truncated' : 'Full File'}
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>
                  {isPreviewTruncated
                    ? `${previewLines.length} / ${rawTotalLines} lines`
                    : `${previewLines.length} lines`} · {formatByteSize(todoContractPayload.fileBytes)}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className={cx('todop-chip', codeWrap && 'on')}
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => setCodeWrap((value) => !value)}
                  aria-pressed={codeWrap}
                >
                  {codeWrap ? 'Wrap: On' : 'Wrap: Off'}
                </button>
                <button
                  type="button"
                  className="todop-chip"
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => void copyFullCode()}
                  disabled={!normalizedPreviewCode}
                >
                  {copiedCode ? (
                    <>
                      <Check className="ic" style={{ width: 12, height: 12, color: 'rgb(var(--c-ok))' }} aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="ic" style={{ width: 12, height: 12 }} aria-hidden="true" />
                      Copy full
                    </>
                  )}
                </button>
              </div>
              <div
                style={{
                  width: '100%',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11,
                  color: 'var(--muted)',
                  overflowWrap: 'break-word',
                  wordBreak: 'normal',
                  lineHeight: 1.4,
                }}
              >
                {renderPathWithBreaks(todoContractPayload.submittedFile)}
              </div>
              {isPreviewTruncated ? (
                <div style={{ fontSize: 11, color: 'rgb(var(--c-warn))', lineHeight: 1.35 }}>
                  Preview ini diambil server sebelum restart ({previewLines.length}/{rawTotalLines} baris) — restart dev server agar submission berikutnya mengirim seluruh file.
                </div>
              ) : null}
            </header>

            <div className="gate-code-scroll thin-scroll">
              {previewLines.length > 0 ? (
                <table className={cx('gate-code-table', codeWrap && 'wrap')}>
                  <tbody>
                    {previewLines.map((line, lineIndex) => (
                      <tr key={lineIndex} className="gate-code-row">
                        <td className="gate-code-ln">{lineIndex + 1}</td>
                        <td className="gate-code-src">{line.length > 0 ? line : <br />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div style={{ padding: 16, fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--faint)', fontStyle: 'italic' }}>
                  (empty file)
                </div>
              )}
            </div>
          </section>
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <span
              style={{
                marginTop: 2,
                borderRadius: 'var(--r-md)',
                background: 'rgb(var(--c-warn) / 0.1)',
                padding: 8,
              }}
            >
              <ShieldAlert className="ic" style={{ width: 20, height: 20, color: 'rgb(var(--c-warn))' }} aria-hidden="true" />
            </span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ margin: 0, fontSize: 14, fontWeight: 500, color: 'rgb(var(--c-ink))' }}>{description}</p>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--muted)' }}>
                {isApology ? (
                  <>
                    Submitted via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_choice</code>{' '}
                    — read it below, then accept or reject (a reason is optional).
                  </>
                ) : isSeize ? (
                  <>
                    Intercepted via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_choice</code>{' '}
                    at continue #{gate.continueCount ?? 10} — Get Lost = another 10 YOLO rounds, SEIZE = apologize only.
                  </>
                ) : (
                  <>
                    Called via{' '}
                    <code style={{ borderRadius: 4, background: 'rgb(var(--c-elev))', padding: '1px 4px', fontSize: 12 }}>agent__harness_lockdown</code>{' '}
                    — accept delivers the notice, reject sends it back with your reason.
                  </>
                )}
              </p>
            </div>
          </div>

          {isSeize && gate.lastReasoningSnippet ? (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 240,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-danger) / 0.05)',
                borderColor: 'rgb(var(--c-danger) / 0.3)',
              }}
            >
              <p style={{ margin: 0, fontSize: 11, fontWeight: 600, letterSpacing: '0.02em', color: 'rgb(var(--c-danger))' }}>
                Intercepted open-block monologue:
              </p>
              <pre
                style={{
                  margin: '6px 0 0',
                  whiteSpace: 'pre-wrap',
                  fontFamily: 'var(--f-mono)',
                  fontSize: 11.5,
                  lineHeight: 1.55,
                  color: 'rgb(var(--c-ink))',
                }}
              >
                {gate.lastReasoningSnippet}
              </pre>
            </div>
          ) : null}

          {isApology ? (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 280,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                background: 'rgb(var(--c-warn) / 0.05)',
                borderColor: 'rgb(var(--c-warn) / 0.3)',
              }}
            >
              <Markdown content={gate.apologyText ?? ''} />
            </div>
          ) : (
            <div
              className="card"
              style={{
                marginTop: 12,
                maxHeight: 240,
                overflow: 'auto',
                borderRadius: 'var(--r-md)',
                padding: '10px 12px',
                whiteSpace: 'pre-wrap',
                fontFamily: 'var(--f-mono)',
                fontSize: 12,
                lineHeight: 1.5,
                color: 'rgb(var(--c-ink))',
                background: 'rgb(var(--c-warn) / 0.05)',
                borderColor: 'rgb(var(--c-warn) / 0.3)',
              }}
            >
              {gate.noticePreview ?? ''}
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            <label
              htmlFor={`gate-reason-${gate.id}`}
              style={{ display: 'block', fontSize: 11, fontWeight: 500, color: 'var(--muted)' }}
            >
              Reason (optional — sent to the model if declined)
            </label>
            <textarea
              id={`gate-reason-${gate.id}`}
              rows={2}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Type why you accept or reject (optional)…"
              style={{
                marginTop: 6,
                width: '100%',
                resize: 'vertical',
                borderRadius: 'var(--r-md)',
                border: '1px solid rgb(var(--c-hairline))',
                background: 'rgb(var(--c-canvas))',
                padding: '8px 10px',
                fontSize: 13,
                color: 'rgb(var(--c-ink))',
              }}
            />
          </div>

          {deciding ? (
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--muted)' }} role="status">
              <Loader2 className="ic spin" aria-hidden="true" />
              Sending verdict…
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}
