// PCP's page around a published one (app/pages/[id]/route.ts). It hands the
// page the visitor's location when the browser gives it, and nothing else:
// the page itself is sandboxed, with no way to PCP.
;(() => {
  const frame = document.querySelector("iframe")
  const watches = new Map()

  window.addEventListener("message", (event) => {
    // Only the page in the frame, never a window it opened.
    if (event.source !== frame.contentWindow || !event.data) return

    const { pcpPage: kind, id, options } = event.data
    // The frame's origin is opaque, so no target can be named; the page's
    // policy (frame-src) lets it show nothing but the published page.
    const answer = (fields) =>
      frame.contentWindow.postMessage({ pcpPage: kind, id, ...fields }, "*")
    const found = ({ coords, timestamp }) =>
      answer({
        position: {
          timestamp,
          coords: {
            latitude: coords.latitude,
            longitude: coords.longitude,
            accuracy: coords.accuracy,
            altitude: coords.altitude,
            altitudeAccuracy: coords.altitudeAccuracy,
            heading: coords.heading,
            speed: coords.speed,
          },
        },
      })
    const failed = ({ code, message }) => answer({ error: { code, message } })

    if (kind === "start") {
      // The page moved on to another of its files: the last one's watches end.
      for (const watch of watches.values()) {
        navigator.geolocation.clearWatch(watch)
      }
      watches.clear()
    } else if (kind === "clear") {
      if (watches.has(id)) navigator.geolocation.clearWatch(watches.get(id))
      watches.delete(id)
    } else if (kind === "permission") {
      if (!navigator.permissions) return answer({ state: "prompt" })
      navigator.permissions.query({ name: "geolocation" }).then(
        ({ state }) => answer({ state }),
        () => answer({ state: "prompt" }),
      )
    } else if (kind === "position" || kind === "watch") {
      if (!navigator.geolocation) {
        failed({ code: 2, message: "This browser has no location." })
      } else if (kind === "position") {
        navigator.geolocation.getCurrentPosition(found, failed, options)
      } else {
        watches.set(
          id,
          navigator.geolocation.watchPosition(found, failed, options),
        )
      }
    }
  })

  // Set here, once this listens, with what the link carried for the page.
  frame.src = frame.dataset.src + location.search + location.hash
})()
