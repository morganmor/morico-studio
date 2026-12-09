import { getSessionMuteOutputOverride } from '../agents/harness-state.js';
import type { ContextMeter } from '../mcp/contextMeter.js';
import type { StreamHandler, StreamParams } from '../sse.js';

export interface AdapterOutputGate {
  isMuted(): boolean;
  emitText(delta: string, options?: { maybeEmitMeter?: boolean }): string;
  sawAnyText(): boolean;
  resetRound(): void;
}

/**
 * Adapter-level silent text output gate.
 *
 * Checks live session harness state on every call so toggling Mute Output in
 * the UI takes effect immediately mid-stream across all provider adapters.
 * Never notifies or injects anything into the model; reasoning and tool calls
 * keep operating untouched. Compaction requests are always exempt.
 */
export function isStreamOutputMuted(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
): boolean {
  if (params.isCompaction === true) return false;
  if (params.sessionId) {
    const live = getSessionMuteOutputOverride(params.sessionId);
    if (live !== undefined) return live;
  }
  return params.settings.muteOutput === true;
}

export function createAdapterOutputGate(
  params: Pick<StreamParams, 'sessionId' | 'settings' | 'isCompaction'>,
  onEvent: StreamHandler,
  meter: ContextMeter,
): AdapterOutputGate {
  let sawText = false;
  return {
    isMuted() {
      return isStreamOutputMuted(params);
    },
    emitText(delta, options) {
      if (!delta) return '';
      sawText = true;
      if (isStreamOutputMuted(params)) {
        return '';
      }
      meter.addOutputChars(delta.length);
      if (options?.maybeEmitMeter) {
        meter.maybeEmit(onEvent);
      }
      onEvent({ type: 'text', delta });
      return delta;
    },
    sawAnyText() {
      return sawText;
    },
    resetRound() {
      sawText = false;
    },
  };
}
