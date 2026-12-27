import type { VoiceScope } from "./device-token"

/**
 * The owner's voice providers, as hello counts them.
 *
 * A stub until the voice setting is built: there are none.
 */

export type VoiceSummary = { providers: number; any_ready: boolean }

export async function voiceSummary(_scope: VoiceScope): Promise<VoiceSummary> {
  return { providers: 0, any_ready: false }
}
