"use client"

import { UsersRound } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useActionState, useState, useTransition } from "react"

import { TokenAvatar } from "@/components/token-avatar"
import { SEARCH_THE_WEB, TOKEN_OPTIONS } from "@/components/token-options"
import { IconTile } from "@/components/ui/icon-tile"
import { Button } from "@kaperkunde/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@kaperkunde/ui/dialog"
import { FormError } from "@kaperkunde/ui/form-status"
import { Input, Select } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  createTokenGroupAction,
  deleteTokenGroupAction,
  followGroupReachAction,
  joinTokenGroupAction,
  leaveTokenGroupAction,
  type CreateGroupResult,
} from "@/lib/actions/token-groups"
import type { OwnDifference, TokenGroup } from "@/lib/core/token-groups"
import type { ActionState } from "@/lib/server/action-state"

/**
 * Groups of assistants that share one set of permissions
 * (lib/core/token-groups.ts): the list on the Assistants page, a group's
 * members, and what an assistant in one has of its own.
 */

type Named = { id: string; name: string }

function names(members: Named[]): string {
  return members.length === 0
    ? "No assistants in it"
    : members.map((member) => member.name).join(", ")
}

/** An action of a row or a page, its error, and whether it is under way. */
function useRowAction() {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function run(action: () => Promise<ActionState>, done?: () => void) {
    startTransition(async () => {
      const result = await action()

      if (result.status === "error") {
        setError(result.error)
      } else {
        setError(null)
        done?.()
      }
    })
  }

  return { pending, error, run }
}

/** The Assistants page's groups, and making one. */
export function TokenGroups({
  groups,
  tokens,
}: {
  groups: TokenGroup[]
  /** Those a group can start from. */
  tokens: Named[]
}) {
  return (
    <ListSection
      title="Groups"
      description="Assistants in a group share one set of permissions: a change to the group reaches each of them, except where one has its own."
      action={tokens.length > 0 ? <NewGroupDialog tokens={tokens} /> : null}
    >
      {groups.length > 0 ? (
        <List as="ul">
          {groups.map((group) => (
            <ListRow
              as="li"
              key={group.id}
              href={`/tokens/groups/${group.id}`}
              icon={<IconTile icon={UsersRound} />}
              title={
                <span className="font-medium break-words">{group.name}</span>
              }
              description={names(group.members)}
            />
          ))}
        </List>
      ) : null}
    </ListSection>
  )
}

function NewGroupDialog({ tokens }: { tokens: Named[] }) {
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="secondary" size="sm" />}>
        New group
      </DialogTrigger>
      <DialogContent>
        <NewGroupForm tokens={tokens} />
      </DialogContent>
    </Dialog>
  )
}

function NewGroupForm({ tokens }: { tokens: Named[] }) {
  const router = useRouter()
  const [state, action] = useActionState<CreateGroupResult, FormData>(
    async (previous, formData) => {
      const result = await createTokenGroupAction(previous, formData)

      if (result.status === "ok") {
        router.push(`/tokens/groups/${result.id}`)
      }

      return result
    },
    { status: "idle" },
  )

  return (
    <form action={action} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <DialogTitle>New group</DialogTitle>
        <DialogDescription>
          The group starts with the permissions of one assistant, which becomes
          its first member. You add the others on the group&apos;s page.
        </DialogDescription>
      </div>
      <Field label="Name" htmlFor="group-name">
        <Input
          id="group-name"
          name="name"
          required
          maxLength={80}
          autoComplete="off"
          placeholder="Everyday assistants"
        />
      </Field>
      <Field
        label="Start from"
        htmlFor="group-base"
        hint="Nothing changes for this assistant."
      >
        <Select id="group-base" name="base">
          {tokens.map((token) => (
            <option key={token.id} value={token.id}>
              {token.name}
            </option>
          ))}
        </Select>
      </Field>
      <FormError error={state.status === "error" ? state.error : null} />
      <DialogFooter>
        <DialogClose render={<Button variant="secondary" />}>
          Cancel
        </DialogClose>
        <SubmitButton pendingText="Creating…">Create group</SubmitButton>
      </DialogFooter>
    </form>
  )
}

function confirmJoin(token: string, group: string): boolean {
  return window.confirm(
    `Put "${token}" in "${group}"? The group's permissions replace its own: its servers, skills, options and every level, blocked ones too. It also reads and changes the memories and skills the group keeps. What should differ you set on its page afterwards.`,
  )
}

/** Who is in a group: each can be taken out, and others put in. */
export function GroupMembers({
  group,
  others,
}: {
  group: TokenGroup
  /** Assistants not in it. */
  others: Named[]
}) {
  const { pending, error, run } = useRowAction()
  const [picked, setPicked] = useState("")
  const chosen = others.find((token) => token.id === picked) ?? others[0]

  return (
    <ListSection
      title="Assistants in this group"
      description="One you take out keeps the permissions it has now, as its own."
    >
      <List as="ul">
        {group.members.length === 0 ? (
          <li className="px-4 py-3.5 text-muted-foreground">
            No assistants in it yet.
          </li>
        ) : null}
        {group.members.map((member) => (
          <ListRow
            as="li"
            key={member.id}
            icon={<TokenAvatar name={member.name} />}
            title={
              <Link
                href={`/tokens/${member.id}`}
                className="break-words text-primary"
              >
                {member.name}
              </Link>
            }
            trailing={
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() => run(() => leaveTokenGroupAction(member.id))}
                aria-label={`Take ${member.name} out`}
              >
                Take out
              </Button>
            }
          />
        ))}
        {chosen ? (
          <li className="flex min-h-14 flex-wrap items-center gap-2 px-4 py-2.5">
            <Select
              aria-label="Assistant to add"
              value={chosen.id}
              onChange={(event) => setPicked(event.target.value)}
              className="h-9 min-w-0 flex-1 basis-56 text-[13px]"
            >
              {others.map((token) => (
                <option key={token.id} value={token.id}>
                  {token.name}
                </option>
              ))}
            </Select>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                if (confirmJoin(chosen.name, group.name)) {
                  run(() => joinTokenGroupAction(chosen.id, group.id))
                }
              }}
            >
              Add to the group
            </Button>
          </li>
        ) : null}
      </List>
      <FormError error={error} />
    </ListSection>
  )
}

/** The last thing on a group's page. */
export function GroupEnd({ group }: { group: TokenGroup }) {
  const { pending, error, run } = useRowAction()
  const router = useRouter()

  return (
    <div className="flex flex-col items-center gap-1 pt-2 text-center">
      <Button
        type="button"
        variant="destructive"
        disabled={pending}
        onClick={() => {
          if (window.confirm(`Delete the group "${group.name}"?`)) {
            run(
              () => deleteTokenGroupAction(group.id),
              () => router.push("/tokens"),
            )
          }
        }}
      >
        Delete group
      </Button>
      <p className="text-xs text-muted-foreground">
        Its assistants keep working, each with the permissions it has now. The
        memories and skills it keeps stay with you, seen by no assistant until
        you give them to one.
      </p>
      <FormError error={error} />
    </div>
  )
}

/** Puts an assistant that is in no group in one: a row under Advanced. */
export function TokenJoinGroup({
  token,
  groups,
}: {
  token: Named
  groups: Named[]
}) {
  const { pending, error, run } = useRowAction()
  const [picked, setPicked] = useState(groups[0]!.id)

  return (
    <ListRow
      title="Put in a group"
      description="It then shares the group's permissions, in place of its own."
      trailing={
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Group"
            value={picked}
            onChange={(event) => setPicked(event.target.value)}
            className="h-8 w-auto max-w-56 text-[13px]"
          >
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={pending}
            onClick={() => {
              const group = groups.find((each) => each.id === picked)

              if (group && confirmJoin(token.name, group.name)) {
                run(() => joinTokenGroupAction(token.id, group.id))
              }
            }}
          >
            Put in group
          </Button>
          <FormError error={error} />
        </div>
      }
    />
  )
}

function differenceWords(difference: OwnDifference): {
  title: string
  detail: string
} {
  if ("on" in difference) {
    const title =
      difference.part === "webSearch"
        ? SEARCH_THE_WEB.label
        : TOKEN_OPTIONS[difference.part].label

    return { title, detail: difference.on ? "On" : "Off" }
  }

  const { all, with: added, without } = difference
  const title = difference.part === "servers" ? "Servers" : "Skills"

  if (all === true) {
    return { title, detail: `Every ${title.toLowerCase().slice(0, -1)}` }
  }

  if (all === false) {
    return {
      title,
      detail: added.length > 0 ? `Only ${added.join(", ")}` : "None",
    }
  }

  const parts = [
    added.length > 0 ? `with ${added.join(", ")}` : null,
    without.length > 0 ? `without ${without.join(", ")}` : null,
  ].filter((part) => part !== null)

  return {
    title,
    detail:
      parts.length > 0
        ? `The group's, ${parts.join(" and ")}`
        : "The group's, but only those chosen while it has every one",
  }
}

/**
 * On the page of an assistant in a group: which group, and the servers,
 * skills and options it has of its own. Its own levels say so where they
 * are set.
 */
export function TokenGroupCard({
  token,
  group,
  differences,
}: {
  token: Named
  group: TokenGroup
  differences: OwnDifference[]
}) {
  const { pending, error, run } = useRowAction()
  const others = group.members.filter((member) => member.id !== token.id)

  return (
    <ListSection
      title="Group"
      description="It shares the group's permissions. What you change on this page is its own, and holds whatever the group has; so is what you answer when it asks."
    >
      <List as="ul" aria-label="Its group">
        <ListRow
          as="li"
          href={`/tokens/groups/${group.id}`}
          icon={<IconTile icon={UsersRound} />}
          title={<span className="break-words">{group.name}</span>}
          description={
            others.length > 0
              ? `Shared with ${names(others)}`
              : "No other assistant in it yet"
          }
        />
        {differences.map((difference) => {
          const { title, detail } = differenceWords(difference)

          return (
            <ListRow
              as="li"
              key={difference.part}
              title={title}
              description={`Its own: ${detail}`}
              trailing={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    run(() => followGroupReachAction(token.id, difference.part))
                  }
                  aria-label={`Use the group's for ${title}`}
                >
                  Use the group&apos;s
                </Button>
              }
            />
          )
        })}
        <ListRow
          as="li"
          title="Leave the group"
          description="It keeps the permissions it has now, as its own."
          trailing={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => run(() => leaveTokenGroupAction(token.id))}
            >
              Leave
            </Button>
          }
        />
      </List>
      <FormError error={error} />
    </ListSection>
  )
}
