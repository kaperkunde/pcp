"use client"

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"

import { FormError } from "@kaperkunde/ui/form-status"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { Input, Select, Textarea } from "@kaperkunde/ui/input"
import {
  backTabAction,
  closeTabAction,
  handBackTabAction,
  navigateTabAction,
  reloadTabAction,
  takeOverTabAction,
} from "@/lib/actions/browser"
import {
  boxEdit,
  editEvents,
  isNamedKey,
  keyPress,
  KEYBOARD_BOX_MAX,
} from "@/lib/browser-keyboard"
import {
  dragToWheel,
  fitSize,
  HOLD_MS,
  mapPoint,
  OVERLAY_TUCK_MS,
  pastTapSlop,
} from "@/lib/browser-fullscreen"
import { BROWSER_INPUT_EVERY_MS, BROWSER_VIEWPORT } from "@/lib/core/constants"
import type { InputEvent } from "@/lib/core/browser/input-protocol"
import type { FrameMetadata } from "@/lib/core/browser/screencast"
import type { TabView } from "@/lib/core/browser/types"
import type { ActionState } from "@/lib/server/action-state"

/**
 * A browser tab on PCP's machine, live: Chromium's pictures of it drawn on
 * a canvas as they come (server-sent events), and, while the owner has
 * taken it over, their mouse and keyboard sent back in batches with each
 * event's own time, so the page sees them at the pace they were made. Shown
 * in the Browser page's tabs view, for the tab chosen there.
 *
 * A canvas cannot take a phone's on-screen keyboard, nor a long press to
 * paste. So the view also keeps a hidden text box: the Keyboard button
 * focuses it, and what the keyboard does to it goes to the page (see
 * `lib/browser-keyboard.ts`). Paste reads the clipboard, or, where the
 * browser will not give it, takes the text in a box you can paste into.
 *
 * A finger on the picture, while the owner has the tab, scrolls the site in
 * it and never PCP's page around it; a tap clicks, a finger held still first
 * presses the mouse there (to drag, or for a button that wants holding), and
 * two fingers still zoom PCP's page.
 *
 * Full screen draws the picture as large as the screen allows (the tab's
 * viewport is not resized; only the picture is scaled, and the pointer is
 * mapped back through where it is drawn). It asks the browser for real full
 * screen and, where that is not offered (iPhone), covers the window instead.
 * Keyboard, Paste and Leave sit over the picture and tuck to the edge while
 * you scroll; Escape always leaves and never goes to the page.
 */

type Status = "connecting" | "live" | "lost" | "closed" | "signed-out" | "full"

const MODIFIERS = (event: {
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}) =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0)

const BUTTONS = ["left", "middle", "right"] as const

export function BrowserTabView({
  tabId,
  initial,
  tokens = [],
}: {
  tabId: string
  initial: TabView
  /** The tokens Hand back can give the tab to (those that reach the browser). */
  tokens?: Array<{ id: string; name: string }>
}) {
  const router = useRouter()
  const canvas = useRef<HTMLCanvasElement>(null)
  const [view, setView] = useState(initial)
  const [status, setStatus] = useState<Status>("connecting")
  const [frames, setFrames] = useState(0)
  const [meta, setMeta] = useState<FrameMetadata | null>(null)
  const [address, setAddress] = useState(initial.url)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Not a transition: a transition stays pending until every refresh the
  // page started has drawn, and a slow tab list would keep the buttons off.
  const [pending, setPending] = useState(false)
  // Hand back offers the token whose tab it was; a tab you opened that no
  // token had yet waits for you to choose one.
  const [handTo, setHandTo] = useState(
    initial.tokenId && tokens.some((token) => token.id === initial.tokenId)
      ? initial.tokenId
      : "",
  )

  const queue = useRef<InputEvent[]>([])
  const sending = useRef(false)
  const seq = useRef(0)
  const lastDown = useRef({ t: -1e9, x: 0, y: 0, count: 0 })
  const metaRef = useRef<FrameMetadata | null>(null)
  // The hidden text box a phone's keyboard types into: what it held after
  // the last edit, whether a word is being composed, and the named keys
  // whose keydown went to the page (so their keyup does too).
  const box = useRef<HTMLTextAreaElement>(null)
  const boxText = useRef("")
  const composing = useRef(false)
  const held = useRef(new Set<string>())
  // The keyboard was up when a finger came down on the picture: it stays.
  const typing = useRef(false)
  const [pasteBox, setPasteBox] = useState<string | null>(null)
  // Right after you take a tab over or hand it back, the stream may still
  // send its state from before: what you chose holds for a moment.
  const pinned = useRef<{ control: TabView["control"]; until: number } | null>(
    null,
  )
  const holding = view.control === "owner"

  // Full screen: the stage is the picture's frame, `full` whether it covers
  // the screen, `screen` the room it has, `tucked` the overlay buttons
  // pushed to the edge while you scroll.
  const stage = useRef<HTMLDivElement>(null)
  const [full, setFull] = useState(false)
  const [screen, setScreen] = useState({ width: 0, height: 0 })
  const [tucked, setTucked] = useState(false)
  const tuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A finger on the picture: a tap clicks, a drag scrolls, and one held
  // still for HOLD_MS presses the mouse (`down`) until it is lifted.
  const touch = useRef<{
    id: number
    start: { x: number; y: number }
    last: { x: number; y: number }
    scrolling: boolean
    down: boolean
  } | null>(null)
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // The pictures: one EventSource, drawn newest-first, reconnecting after
  // a dropped connection unless the tab is gone.
  useEffect(() => {
    let source: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let attempts = 0
    let latest: { data: string; metadata: FrameMetadata } | null = null
    let drawing = false
    let stopped = false
    let opened = false
    let check: AbortController | null = null

    const draw = () => {
      if (drawing || !latest) return
      const frame = latest
      latest = null
      drawing = true
      const image = new Image()
      image.onload = () => {
        const target = canvas.current

        if (target) {
          if (target.width !== image.naturalWidth)
            target.width = image.naturalWidth
          if (target.height !== image.naturalHeight)
            target.height = image.naturalHeight
          target.getContext("2d")?.drawImage(image, 0, 0)
        }

        drawing = false
        draw()
      }
      image.onerror = () => {
        drawing = false
        draw()
      }
      image.src = `data:image/jpeg;base64,${frame.data}`
    }

    const connect = () => {
      source = new EventSource(
        `/api/browser/tabs/${encodeURIComponent(tabId)}/stream`,
      )
      source.addEventListener("open", () => {
        opened = true
        attempts = 0
        setStatus("live")
      })
      source.addEventListener("tab", (event) => {
        const next = JSON.parse((event as MessageEvent).data) as TabView
        const pin = pinned.current
        setView(
          pin && Date.now() < pin.until
            ? { ...next, control: pin.control }
            : next,
        )
      })
      source.addEventListener("frame", (event) => {
        latest = JSON.parse((event as MessageEvent).data)
        metaRef.current = latest!.metadata
        setMeta(latest!.metadata)
        setFrames((count) => count + 1)
        draw()
      })
      source.addEventListener("closed", () => {
        stopped = true
        setStatus("closed")
        source?.close()
      })
      source.addEventListener("full", () => {
        source?.close()

        // Watching before: our own earlier connection may still hold the
        // place for a moment, so it is tried again.
        if (opened) {
          attempts += 1
          setStatus("lost")
          schedule()
          return
        }

        stopped = true
        setStatus("full")
      })
      source.addEventListener("error", () => {
        source?.close()
        if (stopped) return
        attempts += 1
        setStatus("lost")
        schedule()
      })
    }

    // A dropped stream is tried again, further apart each time up to 30 s
    // (with some jitter), and at once when the window comes back. Before each
    // try a HEAD asks whether the tab is still there and the owner still
    // signed in (it takes no place among the viewers); only the server saying
    // the tab is closed or gone, or the owner signed out, ends it.
    const schedule = () => {
      if (retry) clearTimeout(retry)
      const base = Math.min(1000 * attempts, 30_000)
      retry = setTimeout(() => void probe(), base * (0.75 + Math.random() / 2))
    }
    const probe = async () => {
      retry = null
      if (stopped) return
      check = new AbortController()
      try {
        const response = await fetch(
          `/api/browser/tabs/${encodeURIComponent(tabId)}/stream`,
          { method: "HEAD", signal: check.signal },
        )
        if (stopped) return

        if (response.status === 404) {
          stopped = true
          setStatus("closed")
          return
        }

        if (response.status === 401 || response.status === 403) {
          stopped = true
          setStatus("signed-out")
          return
        }
      } catch {
        if (stopped) return
        // Unreachable still: the stream's own attempt decides.
      }
      connect()
    }
    const wake = () => {
      if (stopped || document.visibilityState === "hidden") return
      if (retry) {
        clearTimeout(retry)
        void probe()
      }
    }
    document.addEventListener("visibilitychange", wake)
    window.addEventListener("focus", wake)

    connect()

    return () => {
      stopped = true
      check?.abort()
      document.removeEventListener("visibilitychange", wake)
      window.removeEventListener("focus", wake)
      if (retry) clearTimeout(retry)
      source?.close()
    }
  }, [tabId])

  useEffect(() => {
    if (!editing) setAddress(view.url)
  }, [view.url, editing])

  // The owner's input, sent in order, a batch at a time.
  const flush = useCallback(async () => {
    if (sending.current || queue.current.length === 0) return
    sending.current = true
    const events = queue.current.splice(0, 400)

    try {
      const response = await fetch(
        `/api/browser/tabs/${encodeURIComponent(tabId)}/input`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seq: seq.current++, events }),
        },
      )

      if (response.status === 409) {
        queue.current = []
        setView((current) => ({ ...current, control: "assistant" }))
      }
    } catch {
      // A lost batch is lost; the next one goes on.
    } finally {
      sending.current = false
    }
  }, [tabId])

  useEffect(() => {
    if (!holding) return
    const timer = setInterval(() => void flush(), BROWSER_INPUT_EVERY_MS)
    return () => clearInterval(timer)
  }, [holding, flush])

  // Everything made so far is sent, and answered, before the tab changes
  // hands: what the page refuses once it is not yours would be lost.
  const drain = useCallback(async () => {
    for (
      let turns = 0;
      turns < 50 && (queue.current.length > 0 || sending.current);
      turns += 1
    ) {
      if (sending.current) await new Promise((r) => setTimeout(r, 20))
      else await flush()
    }
  }, [flush])

  const point = (event: { clientX: number; clientY: number }) =>
    mapPoint(
      canvas.current!.getBoundingClientRect(),
      metaRef.current,
      BROWSER_VIEWPORT,
      event,
    )

  const tuck = () => {
    setTucked(true)
    if (tuckTimer.current) clearTimeout(tuckTimer.current)
    tuckTimer.current = setTimeout(() => setTucked(false), OVERLAY_TUCK_MS)
  }

  const enterFullScreen = () => {
    setFull(true)
    // Real full screen where the browser has it; elsewhere (iPhone) the
    // stage already covers the window.
    void stage.current?.requestFullscreen?.().catch(() => undefined)
  }

  const leaveFullScreen = useCallback(() => {
    setFull(false)
    setTucked(false)
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    if (!full) return

    const measure = () =>
      setScreen({
        width: window.visualViewport?.width ?? window.innerWidth,
        height: window.visualViewport?.height ?? window.innerHeight,
      })
    // The browser's own way out (Escape in real full screen) ends it too.
    const onChange = () => {
      if (!document.fullscreenElement) setFull(false)
    }
    // Escape leaves, whatever has the focus, and never reaches the page:
    // the owner can always get out.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      leaveFullScreen()
    }
    const overflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    measure()
    window.addEventListener("resize", measure)
    window.visualViewport?.addEventListener("resize", measure)
    document.addEventListener("fullscreenchange", onChange)
    window.addEventListener("keydown", onKey, true)

    return () => {
      document.body.style.overflow = overflow
      window.removeEventListener("resize", measure)
      window.visualViewport?.removeEventListener("resize", measure)
      document.removeEventListener("fullscreenchange", onChange)
      window.removeEventListener("keydown", onKey, true)
    }
  }, [full, leaveFullScreen])

  useEffect(
    () => () => {
      if (tuckTimer.current) clearTimeout(tuckTimer.current)
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined)
      }
    },
    [],
  )

  const drawn = fitSize(
    {
      width: meta?.deviceWidth ?? BROWSER_VIEWPORT.width,
      height: meta?.deviceHeight ?? BROWSER_VIEWPORT.height,
    },
    screen,
  )

  const push = (event: InputEvent) => {
    if (holding) queue.current.push(event)
  }

  const pushAll = (events: InputEvent[]) => {
    for (const event of events) push(event)
  }

  const stopHoldTimer = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current)
    holdTimer.current = null
  }

  // The finger is no longer one (a second came down to zoom, or the browser
  // took it): what it pressed is let go, and nothing is clicked.
  const dropTouch = (t: number) => {
    stopHoldTimer()
    const finger = touch.current
    touch.current = null
    if (!finger?.down) return
    push({
      type: "up",
      t,
      ...point({ clientX: finger.last.x, clientY: finger.last.y }),
      button: "left",
      buttons: 0,
      clickCount: 1,
      modifiers: 0,
    })
  }

  // A finger still down when the tab changes hands does nothing more.
  useEffect(
    () => () => {
      stopHoldTimer()
      touch.current = null
    },
    [holding],
  )

  const emptyBox = () => {
    if (box.current) box.current.value = ""
    boxText.current = ""
    composing.current = false
  }

  // Up comes the keyboard, and again if it was put away with the back
  // button, which leaves the box focused.
  function openKeyboard() {
    const target = box.current
    if (!target) return
    emptyBox()
    target.blur()
    target.focus()
  }

  async function paste() {
    try {
      const text = await navigator.clipboard.readText()
      if (text) {
        push({
          type: "text",
          t: performance.now(),
          text: text.slice(0, 10_000),
        })
        setError(null)
      } else {
        setError("The clipboard holds no text.")
      }
    } catch {
      // No clipboard on a page that is not secure, or you said no.
      setPasteBox((current) => current ?? "")
    }
  }

  function sendPasted() {
    const text = (pasteBox ?? "").slice(0, 10_000)
    if (text) push({ type: "text", t: performance.now(), text })
    setPasteBox(null)
  }

  // What the keyboard does to the box that a text edit does not carry: a
  // line break, and a delete with nothing left in the box to delete.
  useEffect(() => {
    const target = box.current
    if (!target || !holding) return

    const onBeforeInput = (event: globalThis.InputEvent) => {
      if (event.isComposing) return

      if (
        event.inputType === "insertLineBreak" ||
        event.inputType === "insertParagraph"
      ) {
        event.preventDefault()
        pushAll(keyPress(event.timeStamp, "Enter"))
      } else if (
        event.inputType === "deleteContentBackward" &&
        boxText.current === ""
      ) {
        event.preventDefault()
        pushAll(keyPress(event.timeStamp, "Backspace"))
      }
    }

    target.addEventListener("beforeinput", onBeforeInput)
    return () => target.removeEventListener("beforeinput", onBeforeInput)
    // pushAll reads refs and `holding`, which is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holding])

  // A wheel listener that may prevent the page behind from scrolling.
  useEffect(() => {
    const target = canvas.current
    if (!target || !holding) return

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      if (stage.current?.dataset.full === "true") tuck()
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1
      push({
        type: "wheel",
        t: event.timeStamp,
        ...point(event),
        dx: event.deltaX * scale,
        dy: event.deltaY * scale,
        modifiers: MODIFIERS(event),
      })
    }

    target.addEventListener("wheel", onWheel, { passive: false })
    return () => target.removeEventListener("wheel", onWheel)
    // push and point read refs and `holding`, which is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holding])

  function act(
    run: () => Promise<ActionState>,
    control?: TabView["control"],
    closing = false,
  ) {
    const choose = (chosen: TabView["control"]) => {
      pinned.current = { control: chosen, until: Date.now() + 3_000 }
      setView((current) => ({ ...current, control: chosen }))
    }

    if (control === "owner") choose(control)

    setPending(true)
    void (async () => {
      try {
        if (control === "assistant") {
          await drain()
          choose(control)
        }

        const result = await run()
        setError(result.status === "error" ? result.error : null)

        if (result.status === "error" && control) {
          pinned.current = null
          setView((current) => ({
            ...current,
            control: control === "owner" ? "assistant" : "owner",
          }))
        } else if (control) {
          pinned.current = { control, until: Date.now() + 3_000 }
        }
      } catch {
        setError("That did not go through. Try again.")
        if (control) {
          pinned.current = null
          setView((current) => ({
            ...current,
            control: control === "owner" ? "assistant" : "owner",
          }))
        }
      } finally {
        setPending(false)
      }

      // The view shows what the buttons did and the list around it polls;
      // only closing a tab changes the page, so only that asks for a refresh.
      if (closing) router.refresh()
    })()
  }

  // An assistant handed it over: it goes back when you answer its request.
  const handover = view.handover

  const pasteForm =
    holding && pasteBox !== null ? (
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          sendPasted()
        }}
      >
        <label htmlFor="browser-paste-text" className="text-sm">
          This browser will not hand over the clipboard. Paste the text here and
          send it to the page.
        </label>
        <Textarea
          id="browser-paste-text"
          value={pasteBox}
          maxLength={10_000}
          autoFocus
          onChange={(event) => setPasteBox(event.target.value)}
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={pasteBox === ""}>
            Send to the page
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setPasteBox(null)}
          >
            Cancel
          </Button>
        </div>
      </form>
    ) : null

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-card p-2">
        {holding ? (
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => act(() => backTabAction(tabId))}
            >
              Back
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => act(() => reloadTabAction(tabId))}
            >
              Reload
            </Button>
            <form
              className="flex min-w-0 grow gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                setEditing(false)
                act(() => navigateTabAction(tabId, address))
              }}
            >
              <Input
                aria-label="Address"
                value={address}
                onFocus={() => setEditing(true)}
                onBlur={() => setEditing(false)}
                onChange={(event) => setAddress(event.target.value)}
                className="h-8 min-w-0 grow font-mono text-xs"
              />
              <Button type="submit" size="sm" disabled={pending}>
                Go
              </Button>
            </form>
          </>
        ) : (
          <code
            className="min-w-0 grow truncate rounded-lg bg-field px-3 py-2 text-xs text-muted-foreground"
            data-testid="browser-address"
          >
            {view.url}
          </code>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          {holding ? (
            <Badge>You have this tab</Badge>
          ) : (
            <Badge variant="secondary">Assistants have this tab</Badge>
          )}
          <span className="text-[13px] leading-relaxed text-muted-foreground">
            {status === "connecting"
              ? "Connecting…"
              : status === "lost"
                ? "Connection lost; trying again…"
                : status === "signed-out"
                  ? "You are signed out. Sign in again to watch this tab."
                  : status === "closed"
                    ? "This tab is closed."
                    : status === "full"
                      ? "Too many people are watching this tab."
                      : holding
                        ? handover
                          ? "What you do here goes to the page. The assistant waits until you say Done or Not now on its request."
                          : view.tokenId === null
                            ? "What you do here goes to the page. No assistant sees this tab until you hand it to one."
                            : "What you do here goes to the page. The assistant whose tab it is waits until you hand it back."
                        : "You are watching. Take it over to click and type."}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {holding ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="hidden pointer-coarse:inline-flex"
                data-testid="browser-keyboard-button"
                onClick={openKeyboard}
              >
                Keyboard
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="hidden pointer-coarse:inline-flex"
                data-testid="browser-paste-button"
                onClick={() => void paste()}
              >
                Paste
              </Button>
            </>
          ) : null}
          {holding ? (
            handover ? (
              <Button
                type="button"
                size="sm"
                disabled={pending}
                data-testid="browser-handover-done"
                onClick={() =>
                  act(
                    () => handBackTabAction(tabId, view.tokenId ?? ""),
                    "assistant",
                  )
                }
              >
                Done
              </Button>
            ) : tokens.length === 0 ? (
              <span className="text-[13px] text-muted-foreground">
                No token can use the browser yet, so there is no one to hand it
                to.
              </span>
            ) : (
              <>
                <Select
                  aria-label="Hand back to"
                  className="h-8 w-auto"
                  value={handTo}
                  disabled={pending}
                  onChange={(event) => setHandTo(event.target.value)}
                >
                  {handTo === "" ? (
                    <option value="" disabled>
                      Choose a token…
                    </option>
                  ) : null}
                  {tokens.map((token) => (
                    <option key={token.id} value={token.id}>
                      {token.name}
                    </option>
                  ))}
                </Select>
                <Button
                  type="button"
                  size="sm"
                  disabled={pending || handTo === ""}
                  onClick={() =>
                    act(() => handBackTabAction(tabId, handTo), "assistant")
                  }
                >
                  Hand back
                </Button>
              </>
            )
          ) : (
            <Button
              type="button"
              size="sm"
              disabled={
                pending || status === "closed" || status === "signed-out"
              }
              onClick={() => act(() => takeOverTabAction(tabId), "owner")}
            >
              Take over
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="browser-fullscreen-button"
            onClick={enterFullScreen}
          >
            Full screen
          </Button>
          <Button
            type="button"
            variant="plain"
            size="sm"
            disabled={pending || status === "closed" || status === "signed-out"}
            onClick={() => {
              if (window.confirm("Close this tab?")) {
                act(() => closeTabAction(tabId), undefined, true)
              }
            }}
          >
            Close tab
          </Button>
        </div>
      </div>

      <FormError error={error} />

      {!full ? pasteForm : null}

      <div
        ref={stage}
        data-testid="browser-stage"
        data-full={full}
        className={
          full
            ? "fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-black"
            : "relative w-full max-w-[1280px] overflow-hidden rounded-xl bg-card ring-1 ring-separator"
        }
      >
        <canvas
          ref={canvas}
          width={meta?.deviceWidth ?? BROWSER_VIEWPORT.width}
          height={meta?.deviceHeight ?? BROWSER_VIEWPORT.height}
          tabIndex={holding ? 0 : -1}
          aria-label={`The page in tab ${view.id}: ${view.title || view.url}`}
          data-testid="browser-frame"
          data-frames={frames}
          className={`block outline-none ${full ? "touch-none" : `h-auto w-full ${holding ? "touch-pinch-zoom" : ""}`} ${holding ? "cursor-default select-none focus-visible:ring-2 focus-visible:ring-primary" : "cursor-not-allowed"}`}
          style={
            full && drawn.width > 0
              ? { width: drawn.width, height: drawn.height }
              : {
                  aspectRatio: `${meta?.deviceWidth ?? BROWSER_VIEWPORT.width} / ${meta?.deviceHeight ?? BROWSER_VIEWPORT.height}`,
                }
          }
          onContextMenu={(event) => event.preventDefault()}
          onMouseDown={(event) => {
            // A tap on the picture must not take the focus from the keyboard.
            if (holding && document.activeElement === box.current) {
              event.preventDefault()
            }
          }}
          onPointerMove={(event) => {
            if (!holding) return
            const finger = touch.current

            if (event.pointerType === "touch" && !finger) return
            if (finger && finger.id !== event.pointerId) return

            if (finger && !finger.down) {
              const at = { x: event.clientX, y: event.clientY }
              if (!finger.scrolling && pastTapSlop(finger.start, at)) {
                stopHoldTimer()
                finger.scrolling = true
                if (full) tuck()
              }

              if (finger.scrolling) {
                const rect = event.currentTarget.getBoundingClientRect()
                const frame = metaRef.current
                const delta = dragToWheel(
                  finger.last,
                  at,
                  { width: rect.width, height: rect.height },
                  {
                    width: frame?.deviceWidth ?? BROWSER_VIEWPORT.width,
                    height: frame?.deviceHeight ?? BROWSER_VIEWPORT.height,
                  },
                )
                finger.last = at
                push({
                  type: "wheel",
                  t: event.timeStamp,
                  ...point(event),
                  ...delta,
                  modifiers: 0,
                })
              }
              return
            }

            if (finger) finger.last = { x: event.clientX, y: event.clientY }

            const native = event.nativeEvent
            const samples = native.getCoalescedEvents?.() ?? []

            for (const sample of samples.length > 0 ? samples : [native]) {
              push({
                type: "move",
                t: sample.timeStamp,
                ...point(sample),
                buttons: sample.buttons,
                modifiers: MODIFIERS(sample),
              })
            }
          }}
          onPointerDown={(event) => {
            if (!holding) return
            const fingered = event.pointerType === "touch"

            if (fingered && !event.isPrimary) {
              dropTouch(event.timeStamp)
              return
            }

            typing.current = document.activeElement === box.current
            touch.current = fingered
              ? {
                  id: event.pointerId,
                  start: { x: event.clientX, y: event.clientY },
                  last: { x: event.clientX, y: event.clientY },
                  scrolling: false,
                  down: false,
                }
              : null

            if (typing.current) {
              // What the box holds is about the field before this tap.
              emptyBox()
            } else {
              event.currentTarget.focus({ preventScroll: true })
            }

            event.currentTarget.setPointerCapture(event.pointerId)
            const at = point(event)
            const last = lastDown.current
            const again =
              event.timeStamp - last.t < 500 &&
              Math.abs(at.x - last.x) < 5 &&
              Math.abs(at.y - last.y) < 5
            const count = again ? Math.min(last.count + 1, 3) : 1
            lastDown.current = { t: event.timeStamp, ...at, count }
            // A finger clicks only if it turns out a tap, and presses only
            // once it has stayed where it is.
            if (touch.current) {
              const finger = touch.current
              stopHoldTimer()
              holdTimer.current = setTimeout(() => {
                if (touch.current !== finger || finger.scrolling) return
                finger.down = true
                const t = performance.now()
                push({ type: "move", t, ...at, buttons: 0, modifiers: 0 })
                push({
                  type: "down",
                  t,
                  ...at,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                  modifiers: 0,
                })
              }, HOLD_MS)
              return
            }
            push({
              type: "down",
              t: event.timeStamp,
              ...at,
              button: BUTTONS[event.button] ?? "left",
              buttons: event.buttons,
              clickCount: count,
              modifiers: MODIFIERS(event),
            })
          }}
          onPointerUp={(event) => {
            if (!holding) return
            const finger = touch.current

            // One of two fingers, or one that was dropped.
            if (event.pointerType === "touch" && finger?.id !== event.pointerId)
              return
            if (typing.current) box.current?.focus()

            if (finger?.down) {
              finger.last = { x: event.clientX, y: event.clientY }
              dropTouch(event.timeStamp)
              return
            }

            if (finger) {
              stopHoldTimer()
              touch.current = null
              if (finger.scrolling) return
              const at = point(event)
              const base = {
                t: event.timeStamp,
                ...at,
                button: "left" as const,
                buttons: 1,
                clickCount: lastDown.current.count,
                modifiers: 0,
              }
              push({ type: "move", t: base.t, ...at, buttons: 0, modifiers: 0 })
              push({ type: "down", ...base })
              push({ type: "up", ...base, buttons: 0 })
              return
            }

            push({
              type: "up",
              t: event.timeStamp,
              ...point(event),
              button: BUTTONS[event.button] ?? "left",
              buttons: event.buttons,
              clickCount: lastDown.current.count,
              modifiers: MODIFIERS(event),
            })
          }}
          onPointerCancel={(event) => {
            if (touch.current?.id === event.pointerId) {
              dropTouch(event.timeStamp)
            }
          }}
          onKeyDown={(event) => {
            if (!holding) return
            // Leave paste to the browser, which then fires a paste event.
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key.toLowerCase() === "v"
            )
              return
            event.preventDefault()
            push({
              type: "keydown",
              t: event.timeStamp,
              key: event.key,
              code: event.code,
              keyCode: event.keyCode,
              modifiers: MODIFIERS(event),
              repeat: event.repeat,
            })
          }}
          onKeyUp={(event) => {
            if (!holding) return
            if (
              (event.ctrlKey || event.metaKey) &&
              event.key.toLowerCase() === "v"
            )
              return
            event.preventDefault()
            push({
              type: "keyup",
              t: event.timeStamp,
              key: event.key,
              code: event.code,
              keyCode: event.keyCode,
              modifiers: MODIFIERS(event),
            })
          }}
          onPaste={(event) => {
            if (!holding) return
            event.preventDefault()
            const text = event.clipboardData.getData("text")
            if (text)
              push({
                type: "text",
                t: event.timeStamp,
                text: text.slice(0, 10_000),
              })
          }}
        />
        {holding ? (
          <textarea
            ref={box}
            rows={1}
            aria-label="Keyboard for the page"
            data-testid="browser-keyboard"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            // 16px keeps iOS from zooming in when the box is focused.
            style={{ fontSize: 16 }}
            className="pointer-events-none absolute bottom-0 left-0 h-px w-px resize-none overflow-hidden border-0 p-0 opacity-0 outline-none"
            onCompositionStart={() => {
              composing.current = true
            }}
            onCompositionEnd={() => {
              composing.current = false
            }}
            onInput={(event) => {
              const target = event.currentTarget
              pushAll(
                editEvents(
                  event.timeStamp,
                  boxEdit(boxText.current, target.value),
                ),
              )
              boxText.current = target.value

              // Between words, a box that has grown is emptied.
              if (
                !composing.current &&
                [...target.value].length > KEYBOARD_BOX_MAX
              ) {
                emptyBox()
              }
            }}
            onKeyDown={(event) => {
              const native = event.nativeEvent
              const shortcut = event.ctrlKey || event.metaKey
              // Left to the browser, which then fires a paste event.
              if (shortcut && event.key.toLowerCase() === "v") return

              // Backspace with something in the box to take back is an edit
              // of the box like any other, and keeps the box in step.
              if (
                event.key === "Backspace" &&
                !shortcut &&
                boxText.current !== ""
              )
                return

              // Keys by name, and shortcuts, go as the keys they are; the
              // letters a keyboard types arrive as edits of the box.
              if (
                !shortcut &&
                !isNamedKey({
                  key: event.key,
                  keyCode: event.keyCode,
                  isComposing: native.isComposing,
                })
              )
                return

              event.preventDefault()
              held.current.add(event.key)
              push({
                type: "keydown",
                t: event.timeStamp,
                key: event.key,
                code: event.code,
                keyCode: event.keyCode,
                modifiers: MODIFIERS(event),
                repeat: event.repeat,
              })
            }}
            onKeyUp={(event) => {
              if (!held.current.delete(event.key)) return
              event.preventDefault()
              push({
                type: "keyup",
                t: event.timeStamp,
                key: event.key,
                code: event.code,
                keyCode: event.keyCode,
                modifiers: MODIFIERS(event),
              })
            }}
            onPaste={(event) => {
              event.preventDefault()
              const text = event.clipboardData.getData("text")
              if (text)
                push({
                  type: "text",
                  t: event.timeStamp,
                  text: text.slice(0, 10_000),
                })
            }}
          />
        ) : null}
        {full ? (
          <div
            data-testid="browser-fullscreen-overlay"
            data-tucked={tucked}
            className={`absolute right-0 top-3 z-10 flex max-w-[calc(100%-0.75rem)] flex-col items-end gap-2 transition-all duration-200 hover:translate-x-0 hover:opacity-100 focus-within:translate-x-0 focus-within:opacity-100 ${tucked ? "translate-x-[calc(100%-1.25rem)] opacity-60" : "mr-3"}`}
          >
            <div className="flex gap-2 rounded-xl bg-card/90 p-2 shadow-lg backdrop-blur">
              {holding ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="browser-fullscreen-keyboard"
                    onClick={openKeyboard}
                  >
                    Keyboard
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="browser-fullscreen-paste"
                    onClick={() => void paste()}
                  >
                    Paste
                  </Button>
                </>
              ) : null}
              <Button
                type="button"
                size="sm"
                data-testid="browser-fullscreen-leave"
                onClick={leaveFullScreen}
              >
                Leave full screen
              </Button>
            </div>
            {pasteForm ? (
              <div className="w-72 max-w-full rounded-xl bg-card p-3 shadow-lg">
                {pasteForm}
              </div>
            ) : null}
          </div>
        ) : null}
        {frames === 0 && status !== "closed" ? (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            Waiting for the first picture…
          </p>
        ) : null}
      </div>
    </div>
  )
}
