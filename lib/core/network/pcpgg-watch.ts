import type { ConnectorState } from "@kaperkunde/pcpgg-protocol/connector"

import { PCPGG_RESTART_AFTER_MS } from "./pcpgg"

/**
 * Counts how long PCP has failed to reach pcp.gg, and calls `giveUp` once
 * that has lasted PCPGG_RESTART_AFTER_MS: a container that came up before
 * its host's network can keep a network that never works, and only a new
 * start gives it another. The count runs from the connector's start and from
 * a lost connection, and ends the moment pcp.gg is reached.
 *
 * Reached means online, or an answer from pcp.gg: a close with one of its
 * own codes (4000-4999: a key it refused or that is in use elsewhere, a
 * protocol it did not understand, "try again") came over a working network,
 * and no restart would change it. The connector's status does not carry the
 * code, so the watch reads it off the connector's own socket (`WebSocket`),
 * the newest one only: a socket the connector gave up on a dead line can
 * close many minutes later, after its successor was made.
 */
export function pcpggWatch(giveUp: () => void) {
  let timer: NodeJS.Timeout | undefined
  let answered = false
  /** Sockets made so far; the newest is the connector's. */
  let made = 0

  const reached = () => {
    clearTimeout(timer)
    timer = undefined
  }
  const failing = () => {
    timer ??= setTimeout(giveUp, PCPGG_RESTART_AFTER_MS).unref()
  }

  failing()

  return {
    WebSocket: class extends globalThis.WebSocket {
      constructor(url: string | URL) {
        super(url)
        const mine = ++made
        answered = false
        // Added before the connector's own listener, so it has run by the
        // time the connector reports the status.
        this.addEventListener("close", (event) => {
          if (mine === made) {
            answered = event.code >= 4000 && event.code < 5000
          }
        })
      }
    },
    status(state: ConnectorState): void {
      if (state === "offline" && !answered) {
        failing()
      } else if (state !== "connecting") {
        reached()
      }
    },
    stop: reached,
  }
}
