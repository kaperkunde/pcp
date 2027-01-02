"use client"

import { useActionState, useOptimistic, useState, useTransition } from "react"

import { OwnerConfirmFields } from "@/components/owner-confirm-fields"
import { Button } from "@kaperkunde/ui/button"
import { Card } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SwitchRow } from "@kaperkunde/ui/switch"
import {
  endKnockTrustAction,
  setVoiceKeysAction,
  type UpdateTokenResult,
} from "@/lib/actions/tokens"

/**
 * The owner's phone (lib/core/voice/), where they let it in and on its
 * token's page: what it is, and whether PCP may hand it the voice key.
 */

const SHARE_LABEL = "Share voice keys with this phone"
const SHARE_ABOUT =
  "PCP hands this phone the key of your voice provider (Settings → Voice), so it can speak without sending sound through PCP. Nothing else of your secrets."

/**
 * The consent page's part for a voice sign-in, in place of an assistant's
 * options. The box starts ticked only for PCP's own app (`known`) or as the
 * token it reconnects has it; nothing is written until the owner confirms.
 */
export function VoiceConsentSection({
  known,
  checked,
  onChange,
}: {
  known: boolean
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <ListSection
      title="This is your phone"
      description="Its token works only with the voice app, for calls you make from it. It cannot be used as an assistant's."
    >
      <List>
        <SwitchRow
          id="consent-voice-keys"
          name="voiceKeys"
          label={SHARE_LABEL}
          description={
            <>
              {SHARE_ABOUT}
              {known ? null : (
                <span className="mt-1 block text-warning">
                  PCP does not know this app. Tick this only if you installed it
                  yourself.
                </span>
              )}
            </>
          }
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
      </List>
    </ListSection>
  )
}

/**
 * A phone token's own settings. Sharing the keys asks for the owner first;
 * stopping is at once, and says what it cannot take back.
 */
export function VoiceDeviceSection({
  tokenId,
  shareKeys,
  knocks,
  server,
  locked,
  username,
}: {
  tokenId: string
  shareKeys: boolean
  /** Whether you let knocks on it approve requests. */
  knocks: boolean
  /** The server with this phone's own tools, once it announced itself. */
  server: { id: string; name: string } | null
  locked: boolean
  username: string
}) {
  const [asking, setAsking] = useState(false)
  const [stopping, startStopping] = useTransition()
  const [shared, setShared] = useOptimistic(shareKeys)
  const [result, setResult] = useState<UpdateTokenResult>({ status: "idle" })
  const [, action] = useActionState<UpdateTokenResult, FormData>(
    async (previous, formData) => {
      const answer = await setVoiceKeysAction(previous, formData)
      setResult(answer)
      if (answer.status === "ok") setAsking(false)
      return answer
    },
    { status: "idle" },
  )
  const error = result.status === "error" ? result.error : null

  // No password: a form without "on" stops it.
  function stop() {
    startStopping(async () => {
      setShared(false)
      const formData = new FormData()
      formData.set("id", tokenId)
      setResult(await setVoiceKeysAction(result, formData))
    })
  }

  function endKnocks() {
    setAsking(false)
    startStopping(async () => setResult(await endKnockTrustAction(tokenId)))
  }

  return (
    <ListSection
      title="Your phone"
      description="Its token works only with the voice app. It cannot be used as an assistant's."
    >
      <List>
        <SwitchRow
          id="token-voice-keys"
          label={SHARE_LABEL}
          description={SHARE_ABOUT}
          checked={shared || asking}
          disabled={locked || stopping}
          onChange={(event) => {
            setResult({ status: "idle" })
            if (event.target.checked) {
              setAsking(true)
            } else if (asking) {
              setAsking(false)
            } else {
              stop()
            }
          }}
        />
        <ListRow
          title="Approve with a knock"
          description={
            knocks
              ? "Two knocks on this phone approve the request it just read out to you in full, once."
              : "Off. Turn it on in the app on the phone; PCP then asks you here."
          }
          trailing={
            knocks ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={locked || stopping}
                onClick={endKnocks}
              >
                Turn off
              </Button>
            ) : null
          }
        />
        {server ? (
          <ListRow
            href={`/servers/${server.id}`}
            title={server.name}
            description="Its own tools: the time, where it is, its calendars, reminders and photos, and the app's own log of your voice sessions. They run while the phone is in a call."
          />
        ) : (
          <ListRow
            title="Its own tools"
            description="They show here once the app on the phone has connected."
          />
        )}
      </List>
      {asking ? (
        <form action={action}>
          <Card>
            <p className="text-muted-foreground">
              The phone can then get the key of your voice provider, so PCP asks
              for your password first.
            </p>
            <input type="hidden" name="id" value={tokenId} />
            <input type="hidden" name="voiceKeys" value="on" />
            <OwnerConfirmFields
              idPrefix="voice-keys"
              username={username}
              error={error}
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setAsking(false)}
              >
                Back
              </Button>
              <SubmitButton pendingText="Checking…">Confirm</SubmitButton>
            </div>
          </Card>
        </form>
      ) : null}
      <FormError error={asking ? null : error} />
      <FormNote message={result.status === "ok" ? result.message : null} />
    </ListSection>
  )
}
