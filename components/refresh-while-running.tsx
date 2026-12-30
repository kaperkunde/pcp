"use client"

import { useRouter } from "next/navigation"
import { useEffect } from "react"

/** How often a request that is running is read again, while in view. */
const RUNNING_REFRESH_MS = 2_000

/**
 * On the page of a request whose run goes on after the answer
 * (lib/server/answer-wait.ts): reads the page again until it has ended,
 * when the page no longer shows this.
 */
export function RefreshWhileRunning() {
  const router = useRouter()

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh()
    }, RUNNING_REFRESH_MS)

    return () => clearInterval(timer)
  }, [router])

  return null
}
