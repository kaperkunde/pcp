"use client"

import { useActionState, useOptimistic, useState, useTransition } from "react"

import { AllTokensCheckbox } from "@/components/all-tokens-checkbox"
import { useFeature } from "@/components/features-context"
import { GroupLevelNote, useGroupScope } from "@/components/token-group-scope"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { LocalDate } from "@/components/local-date"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { LEVEL_OPTIONS } from "@/components/token-tools"
import { Button } from "@kaperkunde/ui/button"
import { Checkbox, Input, Select } from "@kaperkunde/ui/input"
import { List, ListSection } from "@kaperkunde/ui/list"
import {
  SegmentedControl,
  type SegmentedOption,
} from "@kaperkunde/ui/segmented-control"
import { SwitchRow } from "@kaperkunde/ui/switch"
import {
  setExitLevelAction,
  setExitLevelSharedAction,
} from "@/lib/actions/exits"
import {
  addFetchSiteAction,
  clearMetSitesAction,
  removeFetchSiteAction,
  setFetchMethodAction,
  setFetchPrivateAction,
  setFetchRuleSharedAction,
  setFetchSiteAction,
  type AddFetchSiteResult,
} from "@/lib/actions/web-fetch"
import type { ActionState } from "@/lib/server/action-state"
import {
  FETCH_METHOD_LABELS,
  FETCH_PRIVATE_LABELS,
  FETCH_SITE_LABELS,
  FETCH_SITE_LEVELS,
  PRIVATE_ADDRESSES_NOT_IN_EDITION,
  TOOL_ACCESS_LABELS,
  type FetchSiteLevel,
  type ToolAccess,
} from "@/lib/core/constants"
import type { ExitLevelView } from "@/lib/core/exits/exits"
import type { MetSitesUse } from "@/lib/core/met-sites"
import type {
  FetchMethodView,
  FetchPrivateView,
  FetchSiteView,
  TokenFetchRules,
} from "@/lib/core/web-fetch"

/** Sites without a level listed before "Show all". */
const SITES_SHOWN = 100

/** A site's level: by its method, or one of the tool levels. */
const SITE_OPTIONS: ReadonlyArray<SegmentedOption<FetchSiteLevel>> = [
  { value: "default", label: "By method" },
  ...(LEVEL_OPTIONS as ReadonlyArray<SegmentedOption<FetchSiteLevel>>),
]

/**
 * What an assistant with this token may fetch through web_fetch: a level
 * per method, then every site it reached for (and the ones you added), each
 * with a level of its own or following the methods, and whether it reaches
 * private addresses (the browser follows the same lines). Any line can be
 * made the one for all tokens.
 */
export function WebFetchCard({
  tokenId,
  rules,
  metSites,
  locked,
  webFetch = true,
  browser = false,
}: {
  tokenId: string
  rules: TokenFetchRules
  /** The sites clearing would remove; left out on a group's page. */
  metSites?: MetSitesUse
  locked: boolean
  /** The token fetches web pages (web_fetch). */
  webFetch?: boolean
  /** The token reaches the browser, which follows these sites too. */
  browser?: boolean
}) {
  const [showAll, setShowAll] = useState(false)
  // A site with a level always shows, however long ago it was used.
  const shownSites = showAll
    ? rules.sites
    : rules.sites.filter(
        (site, index) => index < SITES_SHOWN || site.level !== "default",
      )
  const who =
    useGroupScope() === "group"
      ? "The assistants in this group"
      : "An assistant with this token"

  return (
    <ListSection
      id="web-pages"
      className="scroll-mt-8"
      title={
        webFetch
          ? browser
            ? "Web pages and the browser"
            : "Web pages"
          : "Browser sites"
      }
      description={
        <>
          {webFetch
            ? `${who} can fetch web pages through PCP, with none of your secrets, and from your own network only if you allow it below. `
            : `${who} can open pages in PCP's browser, from your own network only if you allow it below. `}
          A site&apos;s own level decides every request to it; a site set to By
          method gets the level of the request&apos;s method. Each site an
          assistant reaches for shows up here the first time.
          {browser
            ? " The browser opens a page where a GET request may go, and asks you first where one would ask."
            : null}
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <Group
          title="Methods"
          caption="For every site set to By method, including one an assistant has not reached for yet."
        >
          <List as="ul">
            {rules.methods.map((method) => (
              <MethodRow
                key={method.group}
                tokenId={tokenId}
                method={method}
                locked={locked}
              />
            ))}
          </List>
        </Group>

        <Group
          title={`Sites${rules.sites.length > 0 ? ` (${rules.sites.length})` : ""}`}
        >
          <List as="ul">
            {rules.sites.length === 0 ? (
              <li className="px-4 py-3.5 text-muted-foreground">
                No sites yet. The first time an assistant reaches for one, it
                shows up here; you can also add one.
              </li>
            ) : (
              shownSites.map((site) => (
                <SiteRow
                  key={site.host}
                  tokenId={tokenId}
                  site={site}
                  locked={locked}
                />
              ))
            )}
            {shownSites.length < rules.sites.length ? (
              <li className={rowClassName}>
                <Button
                  type="button"
                  variant="plain"
                  size="sm"
                  onClick={() => setShowAll(true)}
                >
                  Show all {rules.sites.length.toLocaleString("en")} sites
                </Button>
              </li>
            ) : null}
            {locked ? null : (
              <li>
                <AddSiteForm tokenId={tokenId} />
              </li>
            )}
          </List>
          {metSites ? <ClearSites tokenId={tokenId} use={metSites} /> : null}
        </Group>

        <Group title="Your own network">
          <List>
            <PrivateRow
              tokenId={tokenId}
              rule={rules.privateAddresses}
              locked={locked}
            />
          </List>
        </Group>

        {rules.exits.length > 0 ? (
          <Group
            title="Exits"
            caption="Where else a request or a tab may go out from, when an assistant names the exit: an SSH server of yours instead of PCP's own address. Blocked unless you allow it; sites are still decided above. Private addresses are then the exit's own network."
          >
            <List as="ul">
              {rules.exits.map((exit) => (
                <ExitRow
                  key={exit.id}
                  tokenId={tokenId}
                  exit={exit}
                  locked={locked}
                />
              ))}
            </List>
          </Group>
        ) : null}
      </div>
    </ListSection>
  )
}

function Group({
  title,
  caption,
  children,
}: {
  title: string
  caption?: string
  children: React.ReactNode
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5 px-1">
        <h3 className="text-sm font-semibold">{title}</h3>
        {caption ? (
          <p className="text-xs text-muted-foreground">{caption}</p>
        ) : null}
      </div>
      {children}
    </section>
  )
}

const rowClassName =
  "flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5"

function MethodRow({
  tokenId,
  method,
  locked,
}: {
  tokenId: string
  method: FetchMethodView
  locked: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [shown, setShown] = useOptimistic({
    access: method.access,
    shared:
      method.own === null && method.inGroup === null && method.shared !== null,
  })
  const [error, setError] = useState<string | null>(null)
  const { label, hint } = FETCH_METHOD_LABELS[method.group]

  function change(access: ToolAccess) {
    startTransition(async () => {
      setShown({ access, shared: false })
      const result = await setFetchMethodAction(tokenId, method.group, access)
      setError(result.status === "error" ? result.error : null)
    })
  }

  function share(shared: boolean) {
    startTransition(async () => {
      setShown({ ...shown, shared })
      const result = await setFetchRuleSharedAction(
        tokenId,
        "method",
        method.group,
        shared,
      )
      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <li className={rowClassName}>
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <code className="text-[13px]">{label}</code>
        <span className="text-xs text-muted-foreground">{hint}</span>
      </span>
      <SegmentedControl<ToolAccess>
        name={`fetch-method:${method.group}`}
        legend={`Web fetch ${label}`}
        size="sm"
        options={LEVEL_OPTIONS}
        value={shown.access}
        onValueChange={change}
        disabled={locked || pending}
      />
      <GroupLevelNote
        tokenId={tokenId}
        target={{ kind: "method", key: method.group }}
        label={label}
        own={method.own !== null}
        inGroup={method.inGroup ? TOOL_ACCESS_LABELS[method.inGroup] : null}
      />
      <AllTokensCheckbox
        checked={shown.shared}
        disabled={locked || pending || method.inGroup !== null}
        label={`All tokens for ${label}`}
        sharedLevel={method.shared ? TOOL_ACCESS_LABELS[method.shared] : null}
        onChange={share}
      />
      <FormError error={error} className="basis-full" />
    </li>
  )
}

function ExitRow({
  tokenId,
  exit,
  locked,
}: {
  tokenId: string
  exit: ExitLevelView
  locked: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [shown, setShown] = useOptimistic({
    access: exit.access,
    shared: exit.own === null && exit.inGroup === null && exit.shared !== null,
  })
  const [error, setError] = useState<string | null>(null)

  function change(access: ToolAccess) {
    startTransition(async () => {
      setShown({ access, shared: false })
      const result = await setExitLevelAction(tokenId, exit.id, access)
      setError(result.status === "error" ? result.error : null)
    })
  }

  function share(shared: boolean) {
    startTransition(async () => {
      setShown({ ...shown, shared })
      const result = await setExitLevelSharedAction(tokenId, exit.id, shared)
      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <li className={rowClassName}>
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <code className="text-[13px]">{exit.name}</code>
        <span className="text-xs text-muted-foreground">
          {exit.label ? `${exit.label} · ` : ""}from {exit.serverName}
        </span>
      </span>
      <SegmentedControl<ToolAccess>
        name={`exit:${exit.id}`}
        legend={`Exit ${exit.name}`}
        size="sm"
        options={LEVEL_OPTIONS}
        value={shown.access}
        onValueChange={change}
        disabled={locked || pending}
      />
      <GroupLevelNote
        tokenId={tokenId}
        target={{ kind: "exit", id: exit.id }}
        label={`the exit ${exit.name}`}
        own={exit.own !== null}
        inGroup={exit.inGroup ? TOOL_ACCESS_LABELS[exit.inGroup] : null}
      />
      <AllTokensCheckbox
        checked={shown.shared}
        disabled={locked || pending || exit.inGroup !== null}
        label={`All tokens for the exit ${exit.name}`}
        sharedLevel={exit.shared ? TOOL_ACCESS_LABELS[exit.shared] : null}
        onChange={share}
      />
      <FormError error={error} className="basis-full" />
    </li>
  )
}

function PrivateRow({
  tokenId,
  rule,
  locked,
}: {
  tokenId: string
  rule: FetchPrivateView
  locked: boolean
}) {
  const [pending, startTransition] = useTransition()
  // A hosted PCP reaches no private address: the line shows off, locked.
  const privateAllowed = useFeature("privateAddresses")
  const [shown, setShown] = useOptimistic({
    access: rule.access,
    shared: rule.own === null && rule.inGroup === null && rule.shared !== null,
  })
  const [error, setError] = useState<string | null>(null)

  function change(allowed: boolean) {
    const access = allowed ? "allowed" : "blocked"

    startTransition(async () => {
      setShown({ access, shared: false })
      const result = await setFetchPrivateAction(tokenId, access)
      setError(result.status === "error" ? result.error : null)
    })
  }

  function share(shared: boolean) {
    startTransition(async () => {
      setShown({ ...shown, shared })
      const result = await setFetchRuleSharedAction(
        tokenId,
        "private",
        "private",
        shared,
      )
      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <>
      <SwitchRow
        id={`fetch-private-${tokenId}`}
        className="flex-wrap"
        label="Private addresses"
        description={
          privateAllowed
            ? "Loopback, private and link-local addresses: a device at home, a service on this machine. Off unless you turn it on; an assistant cannot ask for it. PCP's own address is never reached."
            : `Loopback, private and link-local addresses. ${PRIVATE_ADDRESSES_NOT_IN_EDITION}`
        }
        checked={privateAllowed && shown.access === "allowed"}
        disabled={locked || pending || !privateAllowed}
        onChange={(event) => change(event.target.checked)}
        trailing={
          <>
            <GroupLevelNote
              tokenId={tokenId}
              target={{ kind: "private" }}
              label={"private addresses"}
              own={rule.own !== null}
              inGroup={rule.inGroup ? FETCH_PRIVATE_LABELS[rule.inGroup] : null}
            />
            <AllTokensCheckbox
              checked={shown.shared}
              disabled={
                locked || pending || rule.inGroup !== null || !privateAllowed
              }
              label="All tokens for private addresses"
              sharedLevel={
                rule.shared ? FETCH_PRIVATE_LABELS[rule.shared] : null
              }
              onChange={share}
            />
          </>
        }
      />
      {error ? <FormError error={error} className="px-4 py-2" /> : null}
    </>
  )
}

function SiteRow({
  tokenId,
  site,
  locked,
}: {
  tokenId: string
  site: FetchSiteView
  locked: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [shown, setShown] = useOptimistic({
    level: site.level,
    shared: site.own === null && site.inGroup === null && site.shared !== null,
  })
  const [error, setError] = useState<string | null>(null)

  function change(level: FetchSiteLevel) {
    startTransition(async () => {
      setShown({ level, shared: false })
      const result = await setFetchSiteAction(tokenId, site.host, level)
      setError(result.status === "error" ? result.error : null)
    })
  }

  function share(shared: boolean) {
    startTransition(async () => {
      setShown({ ...shown, shared })
      const result = await setFetchRuleSharedAction(
        tokenId,
        "site",
        site.host,
        shared,
      )
      setError(result.status === "error" ? result.error : null)
    })
  }

  function remove() {
    if (
      shown.shared &&
      !window.confirm(
        `${site.host} is set for all tokens. Remove it for every token?`,
      )
    ) {
      return
    }

    startTransition(async () => {
      const result = await removeFetchSiteAction(tokenId, site.host)
      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <li className={rowClassName} aria-label={site.host}>
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <span className="text-[15px] break-all">{site.host}</span>
        <span className="text-xs text-muted-foreground">
          {site.addedBy === "owner" ? "Added by you" : "Added by an assistant"}
          {" · "}
          {site.lastFetchedAt ? (
            <>
              last fetched <LocalDate value={site.lastFetchedAt} />
            </>
          ) : (
            "not fetched yet"
          )}
        </span>
      </span>
      <SegmentedControl<FetchSiteLevel>
        name={`fetch-site:${site.host}`}
        legend={`Web fetch ${site.host}`}
        size="sm"
        options={SITE_OPTIONS}
        value={shown.level}
        onValueChange={change}
        disabled={locked || pending}
      />
      <GroupLevelNote
        tokenId={tokenId}
        target={{ kind: "site", key: site.host }}
        label={site.host}
        own={site.own !== null}
        canShare={site.own !== "default"}
        inGroup={site.inGroup ? FETCH_SITE_LABELS[site.inGroup] : null}
      />
      <AllTokensCheckbox
        checked={shown.shared}
        disabled={locked || pending || site.inGroup !== null}
        label={`All tokens for ${site.host}`}
        sharedLevel={site.shared ? FETCH_SITE_LABELS[site.shared] : null}
        onChange={share}
      />
      {locked || (site.own === null && site.inGroup !== null) ? null : (
        <Button
          type="button"
          variant="plain"
          size="sm"
          disabled={pending}
          onClick={remove}
          aria-label={`Remove ${site.host}`}
        >
          Remove
        </Button>
      )}
      <FormError error={error} className="basis-full" />
    </li>
  )
}

/**
 * How many sites assistants met PCP keeps, said once that is nearly full,
 * and clearing them: this token's, or every token's (a revoked one's too).
 */
function ClearSites({ tokenId, use }: { tokenId: string; use: MetSitesUse }) {
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ActionState<{ message: string }>>({
    status: "idle",
  })
  const number = (count: number) => count.toLocaleString("en")

  function clear(everyToken: boolean) {
    const count = everyToken ? use.all : use.own

    if (
      !window.confirm(
        `Clear ${number(count)} ${count === 1 ? "site" : "sites"} without a level${everyToken ? ", for every token" : ""}? Levels you set and sites you added stay. A site an assistant reaches for again is listed again.`,
      )
    ) {
      return
    }

    startTransition(async () => {
      setResult(await clearMetSitesAction(everyToken ? null : tokenId))
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2 px-1">
      {use.all >= use.limit * 0.9 ? (
        <p className="basis-full text-xs text-warning">
          PCP keeps the last {number(use.limit)} sites assistants reached for
          and you gave no level, for all tokens together, and has{" "}
          {number(use.all)}. Past that the ones used longest ago make room by
          themselves; a site you want to keep needs a level.
        </p>
      ) : null}
      {use.own > 0 ? (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={pending}
          onClick={() => clear(false)}
        >
          Clear sites without a level ({number(use.own)})
        </Button>
      ) : null}
      {use.all > use.own ? (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={pending}
          onClick={() => clear(true)}
        >
          Clear them for every token ({number(use.all)})
        </Button>
      ) : null}
      <FormError error={result.status === "error" ? result.error : null} />
      <FormNote message={result.status === "ok" ? result.message : null} />
    </div>
  )
}

function AddSiteForm({ tokenId }: { tokenId: string }) {
  const [state, action] = useActionState<AddFetchSiteResult, FormData>(
    addFetchSiteAction,
    { status: "idle" },
  )

  return (
    <form action={action} className={rowClassName}>
      <input type="hidden" name="tokenId" value={tokenId} />
      <label htmlFor={`fetch-site-${tokenId}`} className="sr-only">
        Add a site
      </label>
      <Input
        id={`fetch-site-${tokenId}`}
        name="site"
        required
        maxLength={300}
        autoComplete="off"
        placeholder="Add a site, like example.com"
        className="h-9 min-w-0 flex-1 basis-56"
      />
      <Select
        aria-label="Level"
        name="level"
        defaultValue="allowed"
        className="h-9 w-auto text-[13px]"
      >
        {FETCH_SITE_LEVELS.map((level) => (
          <option key={level} value={level}>
            {FETCH_SITE_LABELS[level]}
          </option>
        ))}
      </Select>
      <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Checkbox name="shared" />
        For all tokens
      </label>
      <SubmitButton variant="secondary" size="sm" pendingText="Adding…">
        Add site
      </SubmitButton>
      <FormError
        error={state.status === "error" ? state.error : null}
        className="basis-full"
      />
      <FormNote
        message={state.status === "ok" ? state.message : null}
        className="basis-full"
      />
    </form>
  )
}
