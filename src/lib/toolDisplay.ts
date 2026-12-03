/**
 * Dedicated client-side translator from Agent `snake_case` tool names & JSON argument keys
 * to clean `camelCase` for User UI display (while Agent wire payloads stay `snake_case`).
 */
export {
  formatToolDisplayName,
  formatToolArgsForDisplay,
  snakeToCamel,
  camelToSnake,
} from '../../shared/toolWire.js';
