/**
 * The other waiting requests an owner's answer settled because the rule it
 * left covers them (#211), as their page names them after the answer.
 * Client components may import this: no core code comes with it.
 */

export type AlsoAllowed = {
  /** Each by its tool, or the site, exit, script or secret it is about. */
  requests: Array<{ what: string; tokenName: string }>
  /** Covered too, past the most one answer settles: still waiting. */
  left: number
}

/** The line above the list. */
export function alsoAllowedLead(also: AlsoAllowed): string | null {
  const count = also.requests.length

  if (count === 0) {
    return null
  }

  return `Also allowed ${count} other waiting ${count === 1 ? "request" : "requests"} this covers.`
}

/** The line under it, when the bound left some it covers waiting. */
export function alsoAllowedLeft(also: AlsoAllowed): string | null {
  if (also.left === 0) {
    return null
  }

  return `${also.left} more ${also.left === 1 ? "is" : "are"} covered and still waiting for you.`
}
