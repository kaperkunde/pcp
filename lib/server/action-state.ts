import {
  fail,
  guarded as kitGuarded,
  ok,
  type ActionState,
} from "@kaperkunde/next-kit"

import {
  NotInEditionError,
  notInEditionMessage,
  type Feature,
} from "@/lib/core/edition"
import { isPcpError } from "@/lib/core/errors"

/**
 * What a Server Action hands back to `useActionState`
 * (@kaperkunde/next-kit's ActionState): the initial state, a failure with a
 * message for the person, or success with whatever the form needs next (a
 * token to show once, an id to navigate to). PCP's work throws a PcpError
 * for what it refuses rather than answering a Result, so `guarded` turns
 * one into the package's failure here, at the edge. An action that needs a
 * feature this edition may not have calls `requireFeature` (or
 * `refuseNotInEdition` before it reads its form) first.
 */
export {
  field,
  fields,
  file,
  IDLE,
  type ActionState,
} from "@kaperkunde/next-kit"

export const UNEXPECTED_ERROR =
  "Something went wrong on PCP's side. Check the server log."

/** Runs the action, turning expected failures into a message. */
export function guarded<T extends object>(run: () => Promise<T>) {
  return kitGuarded<T>(
    async () => {
      try {
        return ok(await run())
      } catch (error) {
        // A feature this edition does not have (lib/core/edition.ts
        // requireFeature) keeps a code of its own, as a tool's answer does.
        if (error instanceof NotInEditionError) {
          return fail("not_in_edition", error.message)
        }

        if (isPcpError(error)) {
          return fail(error.code, error.message)
        }

        throw error
      }
    },
    { unexpected: UNEXPECTED_ERROR },
  )
}

/**
 * The failure for a feature this edition does not have, for an action that
 * answers before `guarded` runs anything (lib/core/edition.ts).
 */
export function refuseNotInEdition<T extends object = Record<never, never>>(
  feature: Feature,
): ActionState<T> {
  return {
    status: "error",
    error: notInEditionMessage(feature),
    code: "not_in_edition",
  }
}
