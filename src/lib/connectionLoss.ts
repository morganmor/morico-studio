/**
 * Errors that mean "the socket between the UI and the Moriko proxy died",
 * not "the model/provider answered with an error".
 *
 * The Vite dev proxy reports these as `read ECONNRESET` / `write ECONNABORTED`
 * on its ws socket; a browser fetch body aborted mid-frame surfaces as
 * `network error` / `terminated` / `premature close`. All of them must trigger
 * the reconnect + journal replay path, otherwise the turn stays frozen with
 * the tool calls that were mid-flight missing from the UI.
 */
export const CONNECTION_LOSS_PATTERN =
  /cannot reach the local moriko proxy|failed to fetch|fetch failed|networkerror|network error|socket hang up|econn(?:refused|reset|aborted)|econnreset|econnaborted|premature close|other side closed|terminated/i;

export function isConnectionLoss(message: string): boolean {
  return CONNECTION_LOSS_PATTERN.test(message);
}
