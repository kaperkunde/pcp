/**
 * The log of the app's voice sessions, and the name it had before: that one
 * sounded like the phone's history of calls. For one release the old name is
 * taken wherever a call, a program or a wrapper names the tool
 * (docs/breaking-changes.md); what the owner set moves along (renamed.ts).
 *
 * To the phone the old name stays for as long as its app does not say that it
 * knows the new one (`session_log` as it announces itself, server.ts).
 */
export const SESSION_LOG_TOOL = "get_session_log"
export const CALL_LOG_TOOL = "get_call_log"

/** The name a server's tool has now, by any name it is called. */
export function currentToolName(kind: string, name: string): string {
  return kind === "device" && name === CALL_LOG_TOOL ? SESSION_LOG_TOOL : name
}

/** The name a server's tool had until this release, if another. */
export function formerToolName(kind: string, name: string): string | null {
  return kind === "device" && name === SESSION_LOG_TOOL ? CALL_LOG_TOOL : null
}

/** What a caller that used the old name is told; null when it did not. */
export function renamedToolNote(kind: string, name: string): string | null {
  const now = currentToolName(kind, name)

  return now === name ? null : `${name} was renamed to ${now}; use ${now}.`
}

/** The name the phone's app knows the tool by. */
export function phoneToolName(
  name: string,
  device: { sessionLog?: boolean },
): string {
  return name === SESSION_LOG_TOOL && !device.sessionLog ? CALL_LOG_TOOL : name
}
