import type { Metadata } from "next"
import Link from "next/link"

import { Badge } from "@kaperkunde/ui/badge"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { LocalDate } from "@/components/local-date"
import {
  AddChatGateway,
  ChatGatewayCard,
  KeptChats,
  LineCheck,
  UseEndpointForChats,
} from "@/components/voice-chat-settings"
import {
  AddVoiceProvider,
  CallSkills,
  UseEndpointForVoice,
  VoiceProviderCard,
} from "@/components/voice-settings"
import { skillsFor } from "@/lib/core/skills"
import { readCallSkills } from "@/lib/core/voice/call-skills"
import { requireChatGateway } from "@/lib/core/voice/chat-config"
import { chatModels } from "@/lib/core/voice/chat-models"
import { chatOverview } from "@/lib/core/voice/chat-settings"
import { orqModels } from "@/lib/core/voice/orq-models"
import { ensureVoiceServer } from "@/lib/core/voice/settings-server"
import { voiceOverview } from "@/lib/core/voice/setup"
import { lineOutcomes } from "@/lib/core/voice/line-check"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Voice" }

export const dynamic = "force-dynamic"

/**
 * Settings → Voice: what PCP Voice speaks with, which of the owner's
 * phones are handed its keys, and the gateways its plain chats go to. The phone links here with `?use=<id>`: an API
 * endpoint or a service of the owner's it could speak with.
 */
export default async function VoiceSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireContext()
  const [{ use }, overview, chats, skills, callSkills] = await Promise.all([
    searchParams,
    voiceOverview(ctx),
    chatOverview(ctx),
    skillsFor(ctx, null, null),
    readCallSkills(ctx),
  ])
  const voiceServer = await ensureVoiceServer(ctx)
  const { providers, candidates, services, phones, secrets } = overview
  const wantedService = services.find((one) => one.id === use)?.id
  const sharing = phones.filter((phone) => phone.shares)

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/settings", label: "Settings" }}
        title="Voice"
        description="What the PCP Voice app on your phone speaks with. Your phone talks to a provider itself, so PCP hands it that provider's key, if you share voice keys with it. A voice you run yourself speaks through PCP and needs no key."
      />

      {providers.map((provider) => (
        <VoiceProviderCard
          key={provider.id}
          provider={provider}
          // Not waited for: the page is there while Orq is asked.
          orqModels={
            provider.orq ? orqModels(ctx, { provider: provider.id }) : null
          }
          handedOver={
            provider.handedOver.length > 0 ? (
              <>
                {provider.handedOver.map(({ phone, at }) => (
                  <span key={`${phone}${at}`} className="block">
                    {phone} last got this key on <LocalDate value={at} />
                  </span>
                ))}
                <span className="block">
                  A phone keeps its copy, also after you remove the provider
                  here: make a new key at the provider to end it.
                </span>
              </>
            ) : null
          }
        />
      ))}

      {voiceServer ? (
        <p className="px-1 text-[13px] leading-relaxed text-muted-foreground">
          An assistant can change the model and voice of a provider here, and
          the model of a chat gateway, when you ask it to, nothing else. It asks
          you first until you give{" "}
          <Link href={`/servers/${voiceServer}`} className="underline">
            its tools
          </Link>{" "}
          another level on the assistant&apos;s page.
        </p>
      ) : null}

      {candidates.length > 0 ? (
        <ListSection
          title="API endpoints you have"
          description="These can speak. Using one hands its key to the phones you share voice keys with; an assistant's levels for it do not count there."
        >
          <List as="ul">
            {[...candidates]
              .sort((a, b) => Number(b.id === use) - Number(a.id === use))
              .map((candidate) => (
                <UseEndpointForVoice
                  key={`${candidate.id}${candidate.baseUrl}${candidate.secret.id}`}
                  candidate={candidate}
                  orqModels={
                    candidate.orq && !candidate.again
                      ? orqModels(ctx, { endpoint: candidate.id })
                      : null
                  }
                  asked={candidate.id === use}
                />
              ))}
          </List>
        </ListSection>
      ) : null}

      <AddVoiceProvider
        key={providers.length}
        services={services}
        secrets={secrets}
        wantedService={wantedService}
      />

      {chats.gateways.map((gateway) => (
        <ChatGatewayCard
          key={gateway.id}
          gateway={gateway}
          // Not waited for, and the page does without.
          models={
            gateway.problem
              ? null
              : requireChatGateway(ctx, gateway.id)
                  .then((one) => chatModels(ctx, one))
                  .then(
                    (models) => models.map(({ id, name }) => ({ id, name })),
                    () => null,
                  )
          }
        />
      ))}

      {chats.candidates.length > 0 ? (
        <ListSection
          title="API endpoints for chats"
          description="These answer chats too. PCP then asks them for your plain chats; an assistant's levels for them do not count there."
        >
          <List as="ul">
            {chats.candidates.map((candidate) => (
              <UseEndpointForChats
                key={`${candidate.id}${candidate.baseUrl}${candidate.secret.id}`}
                candidate={candidate}
              />
            ))}
          </List>
        </ListSection>
      ) : null}

      {chats.gateways.length > 0 ? (
        <LineCheck
          lines={chats.lines}
          gateways={chats.gateways.map(({ id, name }) => ({ id, name }))}
          outcomes={chats.lines.check ? lineOutcomes(ctx) : null}
        />
      ) : null}

      <AddChatGateway
        key={`chats${chats.gateways.length}`}
        secrets={chats.secrets}
      />

      {chats.gateways.length > 0 || chats.kept > 0 ? (
        <KeptChats kept={chats.kept} />
      ) : null}

      <CallSkills
        skills={skills.map(({ id, name, description }) => ({
          id,
          name,
          description,
        }))}
        chosen={callSkills.map((skill) => skill.id)}
      />

      <List>
        <ListRow
          href="/settings/voice/tuning"
          title="Tuning"
          description="How long your phone and PCP wait, how certain they have to be, and how your calls went"
        />
      </List>

      <ListSection
        title="Your phones"
        description={
          sharing.length > 0
            ? "The phones that share voice keys get the key of every provider above that takes one, and no other secret."
            : "No phone gets a voice key at the moment."
        }
      >
        <List as="ul">
          {phones.length === 0 ? (
            <ListRow
              as="li"
              title="None yet"
              description="Sign in to PCP in the PCP Voice app, and your phone shows here."
            />
          ) : (
            phones.map((phone) => (
              <ListRow
                as="li"
                key={phone.id}
                title={
                  <Link href={`/tokens/${phone.id}`} className="underline">
                    {phone.name}
                  </Link>
                }
                trailing={
                  <Badge variant={phone.shares ? "default" : "secondary"}>
                    {phone.shares ? "Shares voice keys" : "No voice keys"}
                  </Badge>
                }
              />
            ))
          )}
        </List>
      </ListSection>
    </PageColumn>
  )
}
