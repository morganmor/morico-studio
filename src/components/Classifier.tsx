import { useEffect, useState } from 'react';
import { Check, Loader2, Pencil, Plus, Trash2, X } from './icons';
import {
  CLASSIFIER_MAX_FEEDBACK_CHARS,
  CLASSIFIER_MAX_PHRASE_CHARS,
  defaultClassifierConfig,
  type ClassifierConfig,
  type ClassifierWordEntry,
} from '../../shared/classifier';
import {
  addClassifierWordApi,
  fetchClassifierConfigApi,
  removeClassifierWordApi,
  updateClassifierConfigApi,
  updateClassifierWordApi,
} from '../lib/api';
import { useStore } from '../store/useStore';
import { Toggle } from './ui';

export function Classifier() {
  const showNotice = useStore((state) => state.showNotice);
  const [config, setConfig] = useState<ClassifierConfig>(() => defaultClassifierConfig());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [wordDraft, setWordDraft] = useState('');
  const [wordError, setWordError] = useState<string | null>(null);

  const [feedbackDraft, setFeedbackDraft] = useState('');
  const [savingFeedback, setSavingFeedback] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');

  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchClassifierConfigApi()
      .then((loaded) => {
        if (cancelled) return;
        setConfig(loaded);
        setFeedbackDraft(loaded.feedbackMessage);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const enabledWordCount = config.words.filter((entry) => entry.enabled).length;
  const totalWordCount = config.words.length;
  const feedbackDirty = feedbackDraft !== config.feedbackMessage;
  const isArmed =
    config.enabled && enabledWordCount > 0 && config.feedbackMessage.trim().length > 0;

  const notifyError = (error: unknown) => {
    showNotice('settings.classifierSaveFailed', undefined, {
      detail: error instanceof Error ? error.message : String(error),
    });
  };

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (busy) return;
    const prev = config;
    setConfig({ ...config, enabled: nextEnabled });
    setBusy(true);
    try {
      const updated = await updateClassifierConfigApi({ enabled: nextEnabled });
      setConfig(updated);
    } catch (error) {
      setConfig(prev);
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveFeedback = async () => {
    if (savingFeedback || !feedbackDirty) return;
    setSavingFeedback(true);
    try {
      const updated = await updateClassifierConfigApi({ feedbackMessage: feedbackDraft });
      setConfig(updated);
      setFeedbackDraft(updated.feedbackMessage);
      showNotice('settings.classifierSaved');
    } catch (error) {
      notifyError(error);
    } finally {
      setSavingFeedback(false);
    }
  };

  const handleAddWord = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const cleaned = wordDraft.replace(/\s+/g, ' ').trim();
    if (!cleaned || busy) return;
    setWordError(null);
    setBusy(true);
    try {
      const updated = await addClassifierWordApi(cleaned);
      setConfig(updated);
      setWordDraft('');
    } catch (error) {
      setWordError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleWord = async (entry: ClassifierWordEntry, nextEnabled: boolean) => {
    if (busy) return;
    const prev = config;
    setConfig({
      ...config,
      words: config.words.map((item) =>
        item.id === entry.id ? { ...item, enabled: nextEnabled } : item,
      ),
    });
    setBusy(true);
    try {
      const updated = await updateClassifierWordApi(entry.id, { enabled: nextEnabled });
      setConfig(updated);
    } catch (error) {
      setConfig(prev);
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  const startEditWord = (entry: ClassifierWordEntry) => {
    setWordError(null);
    setEditingId(entry.id);
    setEditingDraft(entry.phrase);
  };

  const cancelEditWord = () => {
    setEditingId(null);
    setEditingDraft('');
  };

  const commitEditWord = async (id: string) => {
    const cleaned = editingDraft.replace(/\s+/g, ' ').trim();
    if (!cleaned || busy) return;
    setWordError(null);
    setBusy(true);
    try {
      const updated = await updateClassifierWordApi(id, { phrase: cleaned });
      setConfig(updated);
      setEditingId(null);
      setEditingDraft('');
    } catch (error) {
      setWordError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWord = async (id: string) => {
    if (busy) return;
    const prev = config;
    setConfig({ ...config, words: config.words.filter((item) => item.id !== id) });
    if (editingId === id) cancelEditWord();
    setBusy(true);
    try {
      const updated = await removeClassifierWordApi(id);
      setConfig(updated);
    } catch (error) {
      setConfig(prev);
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleClearAllWords = async () => {
    if (busy || totalWordCount === 0) return;
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      window.setTimeout(() => setConfirmClearAll(false), 3500);
      return;
    }
    setConfirmClearAll(false);
    const prev = config;
    setConfig({ ...config, words: [] });
    cancelEditWord();
    setBusy(true);
    try {
      const updated = await updateClassifierConfigApi({ words: [] });
      setConfig(updated);
    } catch (error) {
      setConfig(prev);
      notifyError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="set-panel">
      <div className="set-head">
        <h3>Classifier</h3>
        <p>
          Detects configured words or phrases during model reasoning and delivers your custom system
          injection on the next tool call response without disclosing what triggered it.
        </p>
      </div>

      <div className="set-sec">
        <div className="set-row" style={{ borderTop: 0, paddingTop: 0 }}>
          <div className="min0">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <b>Enable Classifier</b>
              <span className={`cls-status${isArmed ? ' armed' : ''}`}>
                {loading
                  ? 'Loading…'
                  : !config.enabled
                    ? 'Off'
                    : isArmed
                      ? `Active · ${enabledWordCount} word${enabledWordCount === 1 ? '' : 's'}`
                      : enabledWordCount === 0 && !config.feedbackMessage.trim()
                        ? 'Needs words & feedback'
                        : enabledWordCount === 0
                          ? 'Needs detection words'
                          : 'Needs feedback message'}
              </span>
              {loading ? (
                <Loader2
                  className="ic spin"
                  style={{ width: 12, height: 12, color: 'var(--faint)' }}
                  aria-hidden="true"
                />
              ) : null}
            </div>
            <span>
              Monitors reasoning blocks silently; matching never stops the stream or reveals trigger words.
            </span>
          </div>
          <Toggle
            hideLabel
            label="Enable Classifier"
            checked={config.enabled}
            onChange={(checked) => void handleToggleEnabled(checked)}
          />
        </div>
      </div>

      <div className="set-sec">
        <div className="lab">System injection feedback</div>
        <p style={{ margin: '0 0 8px', fontSize: 11.5, lineHeight: 1.45, color: 'var(--muted)' }}>
          Message sent back to the model as a system injection in the next tool call response when
          a match is found. Leave empty to disable injections.
        </p>
        <textarea
          value={feedbackDraft}
          onChange={(event) => setFeedbackDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void handleSaveFeedback();
            }
          }}
          rows={4}
          maxLength={CLASSIFIER_MAX_FEEDBACK_CHARS}
          placeholder="Write the feedback message the classifier should inject to the model..."
          className="field"
          style={{ fontSize: 12.5, minHeight: 88 }}
        />
        <div className="frow" style={{ justifyContent: 'space-between', marginTop: 8 }}>
          <span style={{ fontVariantNumeric: 'tabular-nums' }}>
            {feedbackDraft.length.toLocaleString()} / {CLASSIFIER_MAX_FEEDBACK_CHARS.toLocaleString()} chars
            {feedbackDirty ? ' · Unsaved changes' : config.feedbackMessage.trim() ? ' · Saved' : ''}
          </span>
          <button
            type="button"
            className="btn sm"
            style={{
              borderColor: feedbackDirty ? 'rgb(var(--c-accent) / 0.6)' : undefined,
              background: feedbackDirty ? 'var(--c-accent-soft)' : undefined,
              color: 'rgb(var(--c-ink))',
            }}
            disabled={savingFeedback || !feedbackDirty}
            onClick={() => void handleSaveFeedback()}
          >
            {savingFeedback ? <Loader2 className="ic spin" aria-hidden="true" /> : null}
            Save message
          </button>
        </div>
      </div>

      <div className="set-sec">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            marginBottom: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="lab" style={{ margin: 0 }}>
              Detection words
            </div>
            <span className="cls-count">
              {enabledWordCount} / {totalWordCount} active
            </span>
          </div>
          {totalWordCount > 0 ? (
            <button
              type="button"
              className={confirmClearAll ? 'btn danger xs' : 'btn ghost xs'}
              disabled={busy}
              onClick={() => void handleClearAllWords()}
            >
              {confirmClearAll ? 'Click again to clear all' : 'Clear all'}
            </button>
          ) : null}
        </div>

        <form onSubmit={(event) => void handleAddWord(event)} className="cls-add-row">
          <input
            type="text"
            value={wordDraft}
            onChange={(event) => {
              setWordDraft(event.target.value);
              if (wordError) setWordError(null);
            }}
            maxLength={CLASSIFIER_MAX_PHRASE_CHARS}
            placeholder="Add a word or phrase to detect in reasoning…"
            aria-label="Add word or phrase"
            className="field"
            style={{ minWidth: 0, flex: 1, height: 34, padding: '6px 10px', fontSize: 12.5 }}
          />
          <button
            type="submit"
            className="btn sm"
            style={{
              height: 34,
              borderColor: 'rgb(var(--c-accent) / 0.55)',
              background: 'var(--c-accent-soft)',
              color: 'rgb(var(--c-ink))',
              flexShrink: 0,
            }}
            disabled={busy || !wordDraft.trim()}
          >
            <Plus className="ic" aria-hidden="true" />
            Add word
          </button>
        </form>

        {wordError ? (
          <p style={{ margin: '6px 0 0', fontSize: 11.5, color: 'rgb(var(--c-danger))' }}>
            {wordError}
          </p>
        ) : null}

        <div className="cls-table-wrap inner-scroll">
          {config.words.length === 0 ? (
            <div className="cls-empty">
              No detection words yet. Add words or phrases above to build your classifier table.
            </div>
          ) : (
            <table className="cls-table">
              <thead>
                <tr>
                  <th style={{ width: 38 }}>#</th>
                  <th>Word / Phrase</th>
                  <th style={{ width: 68, textAlign: 'center' }}>Active</th>
                  <th style={{ width: 76, textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {config.words.map((entry, idx) => {
                  const isEditing = editingId === entry.id;
                  return (
                    <tr key={entry.id} className={entry.enabled ? undefined : 'is-off'}>
                      <td className="cls-idx">{idx + 1}</td>
                      <td className="cls-phrase">
                        {isEditing ? (
                          <input
                            type="text"
                            value={editingDraft}
                            onChange={(event) => setEditingDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                void commitEditWord(entry.id);
                              } else if (event.key === 'Escape') {
                                cancelEditWord();
                              }
                            }}
                            maxLength={CLASSIFIER_MAX_PHRASE_CHARS}
                            autoFocus
                            className="field"
                            style={{ height: 28, padding: '3px 8px', fontSize: 12.5 }}
                          />
                        ) : (
                          <span>{entry.phrase}</span>
                        )}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <div style={{ display: 'inline-flex', justifyContent: 'center' }}>
                          <Toggle
                            hideLabel
                            label={`Toggle ${entry.phrase}`}
                            checked={entry.enabled}
                            onChange={(checked) => void handleToggleWord(entry, checked)}
                          />
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="cls-row-acts">
                          {isEditing ? (
                            <>
                              <button
                                type="button"
                                className="ib sm"
                                aria-label="Save edited word"
                                disabled={busy || !editingDraft.trim()}
                                onClick={() => void commitEditWord(entry.id)}
                              >
                                <Check
                                  className="ic"
                                  style={{ color: 'rgb(var(--c-ok))' }}
                                  aria-hidden="true"
                                />
                              </button>
                              <button
                                type="button"
                                className="ib sm"
                                aria-label="Cancel edit"
                                onClick={cancelEditWord}
                              >
                                <X className="ic" aria-hidden="true" />
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="ib sm"
                                aria-label={`Edit ${entry.phrase}`}
                                disabled={busy}
                                onClick={() => startEditWord(entry)}
                              >
                                <Pencil className="ic" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="ib sm cls-del"
                                aria-label={`Remove ${entry.phrase}`}
                                disabled={busy}
                                onClick={() => void handleRemoveWord(entry.id)}
                              >
                                <Trash2 className="ic" aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
