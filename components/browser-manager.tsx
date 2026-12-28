"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  useActionState,
  useEffect,
  useRef,
  useState,
  useTransition,
} from "react"

import { AnsweredBefore } from "@/components/answer-queue"
import { BrowserDescribeForm } from "@/components/browser-describe-form"
import {
  BrowserPersistentProfile,
  BrowserRegionForm,
} from "@/components/browser-persistent-profile"
import { BrowserSignInImport } from "@/components/browser-sign-in-import"
import { BrowserTabView } from "@/components/browser-tab-view"
import { BrowserTabs } from "@/components/browser-tabs"
import { FormError } from "@kaperkunde/ui/form-status"
import { LocalDate } from "@/components/local-date"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Button } from "@kaperkunde/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@kaperkunde/ui/card"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import {
  browserOverviewAction,
  closeBrowserAction,
  closeTabAction,
  enableBrowserAction,
  forgetSitesAction,
  installChromiumAction,
  openTabAction,
} from "@/lib/actions/browser"
import type { BrowserOverview, BrowserToken } from "@/lib/core/browser/owner"
import type { ActionState } from "@/lib/server/action-state"

/** How often the page asks for the tabs and the browser's state. */
const REFRESH_MS = 5_000
/** The same while Chromium is being installed, or the sign-ins saved. */
const PROGRESS_REFRESH_MS = 1_000

type ErrorPlace = "page" | "chromium"

/**
 * The Browser page's sections: adding the browser, its tabs (the tabs view:
 * every tab, its hand-over answered on it, and the one chosen live under
 * them), opening one of your own, the sign-ins it keeps, Chromium on this
 * machine, and what assistants read about it.
 */
export function BrowserManager({
  initial,
  selected,
  tokens,
  serverDescription,
  desktop,
}: {
  initial: BrowserOverview
  /** The tab shown live (`?tab=`), if one is chosen. */
  selected: string | null
  /** The tokens Hand back can give a tab to. */
  tokens: BrowserToken[]
  serverDescription: string
  desktop: boolean
}) {
  const [overview, setOverview] = useState(initial)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<{
    place: ErrorPlace
    message: string
  } | null>(null)
  const router = useRouter()
  const inProgress =
    isInstalling(overview.chromium.install) || overview.signInsSave === "saving"
  // One refresh at a time: a slow browser answers later than the next is
  // due, and an action of yours would wait behind each one queued.
  const refreshing = useRef(false)

  useEffect(() => setOverview(initial), [initial])

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "visible" || refreshing.current) return
      refreshing.current = true
      void browserOverviewAction()
        .then((next) => next && setOverview(next))
        // PCP did not answer: keep what is shown, the next one asks again.
        .catch(() => {})
        .finally(() => {
          refreshing.current = false
        })
    }
    const timer = setInterval(
      refresh,
      inProgress ? PROGRESS_REFRESH_MS : REFRESH_MS,
    )
    return () => clearInterval(timer)
  }, [inProgress])

  function act(
    run: () => Promise<ActionState>,
    { confirm, place = "page" }: { confirm?: string; place?: ErrorPlace } = {},
  ) {
    if (confirm && !window.confirm(confirm)) return

    startTransition(async () => {
      const result = await run()
      setError(
        result.status === "error" ? { place, message: result.error } : null,
      )
      const next = await browserOverviewAction()
      if (next) setOverview(next)
    })
  }

  const errorAt = (place: ErrorPlace) =>
    error?.place === place ? error.message : null
  const { server, chromium, status, profile, persistent, region, tabs } =
    overview
  const { signInsSave } = overview
  const refresh = () =>
    void browserOverviewAction().then((next) => next && setOverview(next))

  return (
    <>
      <AnsweredBefore alone />
      {!server ? (
        <Card className="ring-1 ring-primary/25">
          <CardHeader>
            <CardTitle>Add the browser</CardTitle>
            <CardDescription>
              A web browser on the machine PCP runs on, which assistants can use
              through PCP: open pages, read them, click and type. It keeps its
              sign-ins, encrypted with your vault, between conversations. You
              decide which sites each token opens, as for web fetch, and you can
              watch any tab here and take it over to sign in or solve a CAPTCHA.
              Nothing starts until an assistant or you open a page.
            </CardDescription>
          </CardHeader>
          <CardContent className="items-start">
            <Button
              type="button"
              disabled={pending}
              onClick={() => act(enableBrowserAction)}
            >
              Add the browser
            </Button>
            <FormError error={errorAt("page")} />
          </CardContent>
        </Card>
      ) : null}

      <ListSection
        title="Tabs"
        footer="Every tab open in the browser, the assistants' and yours. An assistant sees only its own tabs: the ones it opened and the ones you hand it. Watch one to see it live, and take it over to click and type: while you have a tab, its assistant leaves it alone."
      >
        <BrowserTabs
          tabs={tabs}
          selected={selected}
          running={status.running}
          disabled={pending}
          onClose={(tab) =>
            act(() => closeTabAction(tab.id), {
              confirm: tab.waiting
                ? "Close this tab? Its assistant's hand-over closes with it."
                : undefined,
            })
          }
        />
        {server ? <OpenTabForm /> : null}
      </ListSection>

      {selected ? (
        <LiveTab
          key={selected}
          tab={tabs.find((tab) => tab.id === selected) ?? null}
          tokens={tokens}
        />
      ) : null}

      <ListSection
        title="Sign-ins"
        footer="The browser keeps the cookies, local storage and IndexedDB of the sites it visits, encrypted with your vault, so a sign-in lasts between conversations: one you make in a tab of your own, or one you import from another browser. Where you have signed in, an assistant with the browser acts as you. It cannot read them: no tool hands back a cookie or runs a script."
      >
        <List>
          <ListRow
            title={
              profile ? (
                <span data-testid="browser-profile">
                  Kept for {profile.sites}{" "}
                  {profile.sites === 1 ? "site" : "sites"} ({profile.cookies}{" "}
                  {profile.cookies === 1 ? "cookie" : "cookies"}), saved{" "}
                  <LocalDate value={profile.savedAt} />.
                </span>
              ) : (
                <span
                  className="text-muted-foreground"
                  data-testid="browser-profile"
                >
                  Nothing kept yet.
                </span>
              )
            }
            description={
              profile?.partial || signInsSave ? (
                <>
                  {profile?.partial ? (
                    <span className="block">
                      Some sites stored more than PCP keeps, so their IndexedDB
                      was left out.
                    </span>
                  ) : null}
                  {signInsSave === "saving" ? (
                    <span className="block" role="status">
                      Saving the newest sign-ins…
                    </span>
                  ) : signInsSave === "failed" ? (
                    <span className="block" role="status">
                      The newest sign-ins could not be saved.{" "}
                      <button
                        type="button"
                        className="cursor-pointer text-primary underline"
                        onClick={() => router.refresh()}
                      >
                        Try again
                      </button>
                    </span>
                  ) : null}
                </>
              ) : null
            }
            trailing={
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={pending || (!profile && !status.running)}
                onClick={() =>
                  act(forgetSitesAction, {
                    confirm: "Close the browser and sign it out of every site?",
                  })
                }
              >
                Forget all sites
              </Button>
            }
          />
          <BrowserSignInImport onDone={refresh} />
        </List>
      </ListSection>

      {server ? (
        <>
          <BrowserPersistentProfile
            persistent={persistent}
            running={status.persistent}
            pending={pending}
            act={act}
            onChanged={refresh}
          />
          <BrowserRegionForm region={region} />
        </>
      ) : null}

      <ListSection
        title="Chromium"
        footer="The browser is Chromium. Where PCP can start a virtual screen for it (in the container), it runs with a window on that screen, as on a desktop; in the Mac app, and on a Mac or Windows machine, it has a window of its own, kept off your screen; anywhere else it runs without a window. It starts with the first page opened and closes once nothing has happened for an hour, or as long as you set on Settings → Resources. A tab you are watching, or one waiting on you after a hand-over, keeps it open."
      >
        <List>
          {chromium.path ? (
            <ListRow
              title={
                status.running
                  ? `Running, with ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"}${windowNote(status.display, chromium.display)}${status.sandbox === false ? ", without Chromium's own sandbox (this machine does not provide one)" : ""}.`
                  : "Not running."
              }
              description={
                <>
                  Found at <code className="break-all">{chromium.path}</code>
                  {chromium.fromInstall ? ", installed by PCP" : null}.
                </>
              }
              trailing={
                status.running ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={pending}
                    onClick={() => act(closeBrowserAction)}
                  >
                    Close the browser
                  </Button>
                ) : null
              }
            />
          ) : (
            <div className="flex flex-col items-start gap-3 px-4 py-4 text-sm">
              <ChromiumInstall
                chromium={chromium}
                desktop={desktop}
                disabled={pending}
                onInstall={() =>
                  act(installChromiumAction, { place: "chromium" })
                }
              />
              {status.running ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => act(closeBrowserAction)}
                >
                  Close the browser
                </Button>
              ) : null}
            </div>
          )}
        </List>
        <FormError
          className="px-1"
          error={errorAt("chromium") ?? (server ? errorAt("page") : null)}
        />
      </ListSection>

      {server ? (
        <ListSection
          title="For assistants"
          description={
            <>
              A token reaches the browser like any server: one that reaches
              every server, or one you picked it for. Which sites it opens
              follows its web fetch sites and GET setting, on{" "}
              <Link href="/tokens" className="text-primary">
                its page
              </Link>
              , and which browser tools it runs without asking, on{" "}
              <Link href={`/servers/${server.id}`} className="text-primary">
                the browser&apos;s server page
              </Link>
              . The name and description are what assistants read.
            </>
          }
        >
          <Card>
            <BrowserDescribeForm
              name={server.name}
              description={serverDescription}
            />
          </Card>
        </ListSection>
      ) : null}
    </>
  )
}

function isInstalling(install: BrowserOverview["chromium"]["install"]) {
  return install.stage === "downloading" || install.stage === "unpacking"
}

/**
 * What the running browser says about its window: on the virtual display,
 * of its own off the screen, or without one, and why when a display or a
 * window was wanted and did not start.
 */
function windowNote(
  running: BrowserOverview["status"]["display"],
  wanted: BrowserOverview["chromium"]["display"],
): string {
  if (running === "virtual") return ", with a window on a virtual display"
  if (running === "window") return ", with a window kept off your screen"
  if (running === "headless") {
    if (wanted === "virtual") {
      return ", without a window (the virtual display did not start)"
    }
    return wanted === "window"
      ? ", without a window (its window did not open)"
      : ", without a window"
  }

  return ""
}

function megabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/** No Chromium found: installing it, and how far that has got. */
function ChromiumInstall({
  chromium,
  desktop,
  disabled,
  onInstall,
}: {
  chromium: BrowserOverview["chromium"]
  desktop: boolean
  disabled: boolean
  onInstall: () => void
}) {
  const { install } = chromium

  if (install.stage === "downloading") {
    const percent =
      install.total !== null
        ? Math.floor((install.received / install.total) * 100)
        : null

    return (
      <div className="flex w-full max-w-md flex-col gap-2" role="status">
        <p>
          Downloading Chromium…{" "}
          {percent !== null
            ? `${percent}% (${megabytes(install.received)} of ${megabytes(install.total!)})`
            : megabytes(install.received)}
        </p>
        {percent !== null ? (
          <div
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label="Chromium download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div
              className="h-full bg-primary transition-[width]"
              style={{ width: `${percent}%` }}
            />
          </div>
        ) : null}
      </div>
    )
  }

  if (install.stage === "unpacking") {
    return <p role="status">Unpacking Chromium…</p>
  }

  return (
    <>
      <p className="text-warning">
        {chromium.outdated
          ? "The Chromium PCP installed was for an earlier version of PCP; this one drives a newer build."
          : "Chromium is not on this machine yet."}
      </p>
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Install Chromium downloads the build PCP drives, about 200 MB, from
        Playwright&apos;s servers into PCP&apos;s data folder
        {chromium.outdated ? ", and removes the earlier one" : null}.
        {desktop ? null : (
          <>
            {" "}
            Or point <code className="text-xs">PCP_BROWSER_EXECUTABLE</code> at
            a Chromium or Chrome already installed.
          </>
        )}
        {chromium.platform === "linux" ? (
          <>
            {" "}
            On Linux, Chromium also needs some system libraries;{" "}
            <code className="text-xs">
              npx playwright install-deps chromium
            </code>{" "}
            adds them.
          </>
        ) : null}
      </p>
      {install.stage === "failed" && install.error ? (
        <p className="text-sm text-destructive" role="alert">
          The install did not finish: {install.error}
        </p>
      ) : null}
      <Button type="button" size="sm" disabled={disabled} onClick={onInstall}>
        {install.stage === "failed" ? "Try again" : "Install Chromium"}
      </Button>
    </>
  )
}

/** The chosen tab, live, to watch or take over; or why it is not there. */
function LiveTab({
  tab,
  tokens,
}: {
  tab: BrowserOverview["tabs"][number] | null
  tokens: BrowserToken[]
}) {
  return (
    <section aria-label="Live tab" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 px-1">
        <h2 className="min-w-0 truncate text-[13px] font-semibold text-muted-foreground">
          {tab ? tab.title || "(no title)" : "Browser tab"}
        </h2>
        <Link
          href="/browser"
          scroll={false}
          className="text-sm text-primary hover:text-accent-foreground"
        >
          Stop watching
        </Link>
      </div>
      {tab ? (
        <BrowserTabView tabId={tab.id} initial={tab} tokens={tokens} />
      ) : (
        <Card>
          <CardContent>
            <p className="text-muted-foreground" role="alert">
              This tab is closed, or the browser has closed since (it closes
              after a while with nothing to do). The tabs above are the open
              ones.
            </p>
          </CardContent>
        </Card>
      )}
    </section>
  )
}

/** A tab of the owner's own, opened taken over, to sign in somewhere. */
function OpenTabForm() {
  const [state, action] = useActionState<ActionState, FormData>(openTabAction, {
    status: "idle",
  })

  return (
    <Card className="gap-3 p-4">
      <form action={action} className="flex flex-col gap-2">
        <Field
          label="Open a tab of your own"
          htmlFor="browser-open-url"
          hint="It opens taken over by you, to sign in somewhere for the assistants; hand it back when they may use it."
        >
          <div className="flex gap-2">
            <Input
              id="browser-open-url"
              name="url"
              required
              maxLength={8192}
              autoComplete="off"
              placeholder="https://example.com/login"
            />
            <SubmitButton variant="secondary" pendingText="Opening…">
              Open
            </SubmitButton>
          </div>
        </Field>
        <FormError error={state.status === "error" ? state.error : null} />
      </form>
    </Card>
  )
}
