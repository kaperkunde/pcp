import type { z } from "zod"

import type { ToolSpec } from "../tools/define"
import type { OwnGuard } from "../tools/guard"

/**
 * What a family of PCP's own tools registers with, each family a module of
 * its own beside this one (lib/core/gateway/). buildGatewayServer calls them
 * in order and hands each what it needs, so a handler reaches only that.
 */

/**
 * buildGatewayServer's register, for a tool behind execute_<tier>. The
 * entries a client lists are registered in gateway.ts alone.
 */
export type RegisterOwnTool = <
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  I extends z.ZodObject<any>,
>(
  spec: ToolSpec<I> & { guard?: OwnGuard },
) => void

/** Annotations of a tool that only reads PCP's own state. */
export const READS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const
/**
 * A proposal: it writes nothing until the owner agrees, and each call is
 * a request of its own.
 */
export const PROPOSES = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const
