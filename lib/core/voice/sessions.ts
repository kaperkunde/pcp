import type { VoiceScope } from "./device-token"

/**
 * Whether the phone can start and reach Claude Code sessions, as the app is
 * told in hello and on its set-up screens.
 *
 * A stub until the sessions part is built: it always says that no sessions
 * service is set up.
 */

type Step = { done: boolean; url: string | null }

export type SessionsSetup = {
  state: "ready" | "no_service" | "signed_out" | "needs_access" | "unreachable"
  server: { id: string; name: string } | null
  steps: {
    service: Step
    sign_in: Step & { who: string | null }
    access: Step
  }
}

export async function sessionsSetup(scope: VoiceScope): Promise<SessionsSetup> {
  const base = scope.publicUrl.replace(/\/+$/, "")

  return {
    state: "no_service",
    server: null,
    steps: {
      service: { done: false, url: `${base}/plugins` },
      sign_in: { done: false, url: null, who: null },
      access: { done: false, url: null },
    },
  }
}
