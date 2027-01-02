"use client"

import { ChevronDown } from "lucide-react"
import Link from "next/link"
import { useActionState, useId, useState } from "react"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import {
  changesServers,
  useSharedInstances,
} from "@/components/shared-definition"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { Textarea } from "@kaperkunde/ui/input"
import { List, ListSection } from "@kaperkunde/ui/list"
import {
  setToolDescriptionAction,
  type ServerActionResult,
} from "@/lib/actions/servers"
import { setToolTierAction } from "@/lib/actions/tool-tiers"
import { showReplacedToolAction } from "@/lib/actions/wrappers"
import {
  ToolGroupsEditor,
  type ShownGrouping,
} from "@/components/tool-groups-editor"
import { ToolTierSelect, type ShownTier } from "@/components/tool-tier-select"
import type { ServerKind } from "@/lib/core/servers"
import { cn } from "@/lib/utils"

export type ServerTool = {
  name: string
  title: string | null
  description: string
  descriptionOverride: string | null
  /** An API endpoint's tool: the request it makes. */
  operation: { method: string; path: string } | null
  /** Wrappers' tools that stand in for this one in search. */
  replacedBy?: Array<{ id: string; name: string; tool: string }>
  /** Its tier: Read, Write or Destructive, and whether you chose it. */
  tier: ShownTier
  /** The groups its level depends on, if the owner made some (#232). */
  grouping?: ShownGrouping | null
  /** The names of the arguments its schema lists, to group by. */
  argumentNames?: string[]
}

/** What a tool's tier is for, under every server's tools. */
const TIERS_ABOUT =
  "Each tool's tier (Read, Write or Destructive) says how much it can do: assistants run it through the entry for its tier, and an app can let Read tools through without asking each time. Default is what the tool says of itself."

/** How many tools the page shows before "Show all". */
const PREVIEW = 5

function about(kind: ServerKind): string {
  switch (kind) {
    case "openapi":
      return "What an assistant can find with search. Each one is an operation from the schema; rewrite a description when the schema's wording would not help it choose."
    case "jmap":
    case "imap":
      return "What an assistant can find with search: the same mail tools for every account, less those a read-only account or one that cannot send leaves out."
    case "caldav":
      return "What an assistant can find with search: the same calendar and reminder tools for every account, less the ones that change things on a read-only account."
    case "ssh":
      return "What an assistant can find with search: run_command, one command per call. Leave it at ask, and you see each command before it runs."
    case "storage":
      return "What an assistant can find with search: listing, finding, getting and saving files in this folder, making folders, moving and deleting, never outside it. Delete removes for good; leave it at ask."
    case "service":
      return "What an assistant can find with search: the service's status and logs, and starting, stopping and restarting it. The tools the service itself offers are on the server it serves."
    case "browser":
      return "What an assistant can find with search: the browser's own tools. Allow the ones that only read a page, and keep the ones that act on it at ask until you trust the assistant there."
    case "device":
      return "What an assistant can find with search, for the parts your phone lets the app use. They run only while the phone is in a call, and ask you first until you set a level. The session log, the app's own log of your voice sessions, is allowed for all tokens until you choose otherwise."
    case "voice":
      return "What an assistant can find with search: reading what PCP Voice speaks with, and changing the model or voice of a provider you added. Never a provider, an address or a key. They ask you first until you set a level."
    case "support":
      return "What an assistant can find with search: listing and reading the reports about PCP that assistants wrote, sending one to PCP's support, and discarding one. They ask you first until you set a level. Allow send_report, and reports go out without you reading them."
    case "log":
      return "What an assistant can find with search: reading the request log. Its own calls are allowed for all tokens until you choose otherwise; what your other assistants did asks you first."
    case "wrapper":
      return "What an assistant can find with search: each one runs its program. For a token, a tool here is blocked wherever a tool it calls is, and asks you wherever one of them asks."
    default:
      return "What an assistant can find with search. Rewrite a description when the server's own wording would not help it choose."
  }
}

function none(kind: ServerKind): string {
  switch (kind) {
    case "openapi":
      return "No operations are offered yet. Re-read the schema, or replace it under Advanced."
    case "jmap":
    case "imap":
      return "No tools yet: PCP offers them once it has signed in. Check the settings under Advanced, then check the account again, or connect it."
    case "caldav":
      return "No tools yet: PCP offers them once it has signed in and found your calendars. Check the settings under Advanced, then check the account again."
    case "ssh":
      return "No tools yet: check the sign-in again."
    case "service":
      return "No tools yet: check the service again."
    case "storage":
      return "No tools yet: check the folder again."
    case "browser":
      return "No tools yet: check the browser again."
    case "device":
      return "No tools: the phone offers none now. Turn on calendars, reminders, photos or location in the app's settings on the phone."
    case "voice":
    case "support":
    case "log":
      return "No tools yet: refresh them."
    default:
      return "No tools known yet. Connect the server, or refresh its tools."
  }
}

/**
 * A server's tools: the first few on the page, the rest one click away (a
 * server can bring hundreds). Each one's description can be rewritten in
 * the owner's words.
 */
export function ServerTools({
  serverId,
  kind,
  tools,
}: {
  serverId: string
  kind: ServerKind
  tools: ServerTool[]
}) {
  const [all, setAll] = useState(false)
  const listId = useId()
  const more = tools.length > PREVIEW
  const shown = all || !more ? tools : tools.slice(0, PREVIEW)
  const expanded = all || !more

  return (
    <ListSection
      title={
        // The count names the section for assistive technology and tests;
        // pressing it shows every tool, as "Show all" does.
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setAll((value) => !value)}
          disabled={!more}
          className="-mx-1 inline-flex cursor-pointer items-center gap-1 rounded-md px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default"
        >
          Tools ({tools.length})
          {more ? (
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5 transition-transform",
                expanded && "rotate-180",
              )}
            />
          ) : null}
        </button>
      }
      action={
        more ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setAll((value) => !value)}
          >
            {all ? "Show fewer" : `Show all ${tools.length}`}
          </Button>
        ) : null
      }
      footer={`${about(kind)} ${TIERS_ABOUT}`}
    >
      {tools.length === 0 ? (
        <List>
          <p className="px-4 py-4 text-[13px] text-muted-foreground">
            {none(kind)}
          </p>
        </List>
      ) : (
        <List as="ul" id={listId}>
          {shown.map((tool) => (
            <ToolRow
              key={tool.name}
              serverId={serverId}
              tool={tool}
              readTools={tools
                .filter((each) => each.tier.tier === "read")
                .map((each) => each.name)}
            />
          ))}
        </List>
      )}
    </ListSection>
  )
}

function ToolRow({
  serverId,
  tool,
  readTools,
}: {
  serverId: string
  tool: ServerTool
  readTools: string[]
}) {
  const [editing, setEditing] = useState(false)
  const [state, action] = useActionState<ServerActionResult, FormData>(
    setToolDescriptionAction,
    { status: "idle" },
  )
  const replaced = tool.replacedBy && tool.replacedBy.length > 0
  // A tool's description is its definition's, on every server of it.
  const instances = useSharedInstances()
  const shared = instances.length > 1

  return (
    <li
      id={`tool-${encodeURIComponent(tool.name)}`}
      className="flex scroll-mt-20 flex-col gap-1.5 px-4 py-3 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {tool.operation ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-semibold text-muted-foreground">
              {tool.operation.method}
            </span>
          ) : null}
          <code className="text-[13px] break-all text-foreground">
            {tool.name}
          </code>
          {tool.title ? (
            <span className="text-xs text-muted-foreground">{tool.title}</span>
          ) : null}
          {tool.operation ? (
            <code className="text-xs break-all text-muted-foreground">
              {tool.operation.path}
            </code>
          ) : null}
          {tool.descriptionOverride ? (
            <Badge variant="default">edited</Badge>
          ) : null}
          {replaced ? (
            <Badge variant="secondary">Left out of search</Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-start justify-end gap-2">
          <ToolTierSelect
            action={setToolTierAction}
            fields={{ serverId, tool: tool.name }}
            tool={tool.name}
            shown={tool.tier}
            confirmText={
              shared
                ? `${changesServers(instances)}. Change this tool's tier for all of them?`
                : undefined
            }
          />
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setEditing((value) => !value)}
          >
            {editing ? "Cancel" : "Edit description"}
          </Button>
        </div>
      </div>
      {editing ? (
        <form
          action={action}
          onSubmit={(event) => {
            if (
              shared &&
              !window.confirm(
                `${changesServers(instances)}. Save this description for all of them?`,
              )
            ) {
              event.preventDefault()
            }
          }}
          className="flex flex-col gap-2"
        >
          <input type="hidden" name="serverId" value={serverId} />
          <input type="hidden" name="tool" value={tool.name} />
          <Textarea
            name="description"
            defaultValue={tool.descriptionOverride ?? tool.description}
            aria-label={`Description of ${tool.name}`}
            maxLength={2000}
          />
          <p className="text-xs text-muted-foreground">
            What assistants read about it. Leave it empty to go back to the
            original description.
            {shared ? ` ${changesServers(instances)}.` : null}
          </p>
          <FormError error={state.status === "error" ? state.error : null} />
          <div>
            <SubmitButton size="sm" pendingText="Saving…">
              Save description
            </SubmitButton>
          </div>
        </form>
      ) : (tool.descriptionOverride ?? tool.description) ? (
        <p
          className="line-clamp-3 text-[13px] leading-relaxed whitespace-pre-line text-muted-foreground"
          title={tool.descriptionOverride ?? tool.description}
        >
          {tool.descriptionOverride ?? tool.description}
        </p>
      ) : null}
      {tool.argumentNames && tool.argumentNames.length > 0 ? (
        <ToolGroupsEditor
          serverId={serverId}
          tool={tool.name}
          grouping={tool.grouping ?? null}
          argumentNames={tool.argumentNames}
          readTools={readTools.filter((name) => name !== tool.name)}
        />
      ) : null}
      {replaced ? (
        <ReplacedNote
          serverId={serverId}
          tool={tool.name}
          by={tool.replacedBy!}
        />
      ) : null}
    </li>
  )
}

/**
 * A tool a wrapper stands in for: assistants find the wrapper's instead, and
 * can still call this one by name. Showing it again takes it out of what
 * every wrapper replaces.
 */
function ReplacedNote({
  serverId,
  tool,
  by,
}: {
  serverId: string
  tool: string
  by: Array<{ id: string; name: string; tool: string }>
}) {
  const [state, action] = useActionState<ServerActionResult, FormData>(
    showReplacedToolAction,
    { status: "idle" },
  )

  return (
    <form action={action} className="flex flex-col items-start gap-2">
      <input type="hidden" name="serverId" value={serverId} />
      <input type="hidden" name="tool" value={tool} />
      <p className="text-xs leading-relaxed text-muted-foreground">
        Left out of search and list_tools: assistants find{" "}
        {by.map((entry, index) => (
          <span key={`${entry.id}/${entry.tool}`}>
            {index > 0 ? ", " : null}
            <Link href={`/servers/${entry.id}`} className="text-primary">
              {entry.name}
            </Link>{" "}
            <code>{entry.tool}</code>
          </span>
        ))}{" "}
        instead. It can still be called by its name.
      </p>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
      <SubmitButton size="xs" variant="secondary" pendingText="Showing…">
        Show it in search again
      </SubmitButton>
    </form>
  )
}
