/**
 * The tools of the owner's servers that do nothing but put a request of
 * their own in front of the owner, whatever the token's level: a service's
 * image update, and the browser's old names for PCP's request_secret and
 * change_secret_scope. That request shows exactly what would happen and is
 * the only yes that makes it, so asking about the call first would ask the
 * owner twice for one thing: at Ask such a tool runs at once and asks with
 * its own request (gateway-servers.ts). Blocked still blocks it, and a
 * level of a group of its arguments still counts.
 *
 * A service's `update` may do more at Allowed: deploy an image the owner's
 * automatic updates cover. At Ask it never does, whatever calls it: where
 * the call is made, upstream.ts reads the token's own level again and hands
 * that in only at Allowed.
 *
 * Only a tool that changes nothing before that answer belongs here: not
 * the browser's hand_over, which takes the tab from the assistants as it
 * asks, nor one that asks for some of its calls only.
 */
const PROPOSAL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  service: ["update"],
  browser: ["request_secret", "update_secret_sites"],
}

/** Whether every call of the tool only proposes, in a request of its own. */
export function onlyProposes(kind: string, tool: string): boolean {
  return (
    Object.hasOwn(PROPOSAL_TOOLS, kind) && PROPOSAL_TOOLS[kind]!.includes(tool)
  )
}
