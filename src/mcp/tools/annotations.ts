import { ToolAnnotations } from '../../types';

/**
 * Hints for a tool that only reads. Must be used by exactly the tools TOOL_SCOPE_MAP grants to
 * happyfox:read, since clients may run a read-only tool without asking the user.
 * destructiveHint and idempotentHint mean nothing on a read-only tool; they are still stated so
 * no client falls back to the defaults (destructive, not idempotent, open world).
 */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

/**
 * Hints for a tool that writes, by the definitions of ToolAnnotations in the MCP schema.
 * @param destructive - false only when the tool purely adds; true when it may delete or overwrite anything
 * @param idempotent - true only when repeating the same call changes nothing further
 * @param openWorld - true when the call can reach beyond the HappyFox account, e.g. by emailing a
 *   contact or an outside address
 */
export function writes(hints: { destructive: boolean; idempotent: boolean; openWorld: boolean }): ToolAnnotations {
  return {
    readOnlyHint: false,
    destructiveHint: hints.destructive,
    idempotentHint: hints.idempotent,
    openWorldHint: hints.openWorld
  };
}
