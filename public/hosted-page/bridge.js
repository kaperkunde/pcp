// In a page published with PCP, before its own scripts. The page runs in a
// sandbox with an origin of its own, which browsers give no location (Safari
// always refuses), so navigator.geolocation asks PCP's page around it
// (shell.js) instead, and the browser asks the visitor there as usual.
;(() => {
  // Opened by itself, or in a frame of the page's own: nobody to ask.
  if (window.parent === window || window.parent !== window.top) return

  const shell = window.parent
  const waiting = new Map()
  let last = 0

  shell.postMessage({ pcpPage: "start" }, "*")

  function ask(kind, options, answer) {
    const id = ++last
    waiting.set(id, { kind, answer })
    shell.postMessage({ pcpPage: kind, id, options }, "*")
    return id
  }

  window.addEventListener("message", (event) => {
    if (event.source !== shell || !event.data || !event.data.pcpPage) return

    const asked = waiting.get(event.data.id)
    if (!asked) return
    if (asked.kind !== "watch") waiting.delete(event.data.id)
    event.stopImmediatePropagation()
    asked.answer(event.data)
  })

  function located(success, failure) {
    if (typeof success !== "function") {
      throw new TypeError("The success callback is not a function.")
    }

    return ({ position, error }) => {
      if (position) {
        success(position)
      } else if (typeof failure === "function") {
        failure({
          ...error,
          PERMISSION_DENIED: 1,
          POSITION_UNAVAILABLE: 2,
          TIMEOUT: 3,
        })
      }
    }
  }

  // Plain values only: an options object may hold what cannot be sent.
  const plain = (options) => ({
    enableHighAccuracy: Boolean(options && options.enableHighAccuracy),
    ...(options && options.timeout >= 0 && Number.isFinite(options.timeout)
      ? { timeout: Number(options.timeout) }
      : {}),
    ...(options && options.maximumAge >= 0
      ? { maximumAge: Number(options.maximumAge) }
      : {}),
  })

  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      getCurrentPosition(success, failure, options) {
        ask("position", plain(options), located(success, failure))
      },
      watchPosition(success, failure, options) {
        return ask("watch", plain(options), located(success, failure))
      },
      clearWatch(id) {
        if (waiting.delete(id)) {
          shell.postMessage({ pcpPage: "clear", id }, "*")
        }
      },
    },
  })

  // Map libraries look here before they ask for the location.
  if (navigator.permissions) {
    const query = navigator.permissions.query.bind(navigator.permissions)

    Object.defineProperty(navigator.permissions, "query", {
      configurable: true,
      value: (descriptor) =>
        descriptor && descriptor.name === "geolocation"
          ? new Promise((resolve) => {
              ask("permission", null, ({ state }) =>
                resolve(
                  Object.assign(new EventTarget(), {
                    name: "geolocation",
                    state,
                    onchange: null,
                  }),
                ),
              )
            })
          : query(descriptor),
    })
  }

  // PCP's page frames nothing but the page itself, so a link to another site
  // opens in a tab of its own.
  document.addEventListener(
    "click",
    (event) => {
      const link =
        event.target instanceof Element && event.target.closest("a[href]")

      if (
        link &&
        !link.target &&
        /^https?:$/.test(link.protocol) &&
        link.host !== location.host
      ) {
        link.target = "_blank"
        link.rel = "noopener"
      }
    },
    true,
  )
})()
