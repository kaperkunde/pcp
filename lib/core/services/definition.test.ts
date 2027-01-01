import { describe, expect, it } from "vitest"

import { NO_FOLDERS } from "./folders"
import {
  checkEnvBindings,
  checkPlainValues,
  parsePublish,
  parseServiceDefinition,
  pcpEnv,
  reachUrl,
  serviceOrigin,
  trimPath,
  tunnelAddress,
  type ServiceDefinitionInput,
} from "./definition"
import {
  buildScript,
  envFile,
  pickDigests,
  runReference,
  runScript,
  runWords,
} from "./engine"

// A service's definition and where one runs, checked field by field before
// any of it reaches an engine command, and the commands built from them.

const DIGEST = `sha256:${"a".repeat(64)}`

const BASE: ServiceDefinitionInput = {
  image: `ghcr.io/docling-project/docling-serve@${DIGEST}`,
  source: "ghcr.io/docling-project/docling-serve:latest",
  ports: [{ container: 5001 }],
  env: [
    { name: "DOCLING_API_KEY", required: true },
    { name: "LOG_LEVEL", value: "info" },
  ],
  volumes: [{ name: "models", path: "/opt/app-root/src/.cache" }],
  health: { kind: "http", port: 5001, path: "/health" },
  registers: {
    kind: "openapi",
    port: 5001,
    specPath: "/openapi.json",
    auth: {
      env: "DOCLING_API_KEY",
      header: "X-Api-Key",
      template: "{{secret}}",
    },
  },
}

function withChange(change: Record<string, unknown>) {
  return { ...BASE, ...change }
}

describe("parseServiceDefinition", () => {
  it("takes a full definition and fills in the defaults", () => {
    const definition = parseServiceDefinition(BASE)
    expect(definition.args).toEqual([])
    expect(definition.env[1]).toEqual({
      name: "LOG_LEVEL",
      description: "",
      required: false,
      plain: false,
      value: "info",
    })
    expect(definition.registers).toMatchObject({ basePath: "/" })
  })

  it.each([
    ["an image by tag", { image: "nginx:latest" }],
    ["an image with an option's dash", { image: `-v@${DIGEST}` }],
    ["an image with a shell word", { image: `$(id)@${DIGEST}` }],
    ["a short digest", { image: "nginx@sha256:abc" }],
    ["a source with a space", { source: "nginx latest" }],
    ["a port out of range", { ports: [{ container: 70000 }] }],
    ["a port twice", { ports: [{ container: 1 }, { container: 1 }] }],
    ["a variable with a dash", { env: [{ name: "BAD-NAME" }] }],
    ["a variable with a $", { env: [{ name: "A$(id)" }] }],
    ["a fixed value on two lines", { env: [{ name: "A", value: "a\nb" }] }],
    ["a host path as a volume", { volumes: [{ name: "/etc", path: "/x" }] }],
    ["a volume path going up", { volumes: [{ name: "v", path: "/a/../etc" }] }],
    ["a volume path with a colon", { volumes: [{ name: "v", path: "/a:ro" }] }],
    ["a relative mount path", { volumes: [{ name: "v", path: "data" }] }],
    ["an argument with a control character", { args: ["a\u0007"] }],
    [
      "a health check on a port it does not publish",
      { health: { kind: "http", port: 80, path: "/" } },
    ],
    [
      "a health path with a query",
      { health: { kind: "http", port: 5001, path: "/h?x=1" } },
    ],
    ["an unknown key", { privileged: true }],
    [
      "registering an unknown kind",
      { registers: { kind: "exec", port: 5001 } },
    ],
    [
      "an MCP server's secret from no variable",
      {
        registers: {
          kind: "mcp",
          port: 5001,
          path: "/mcp",
          auth: {
            env: "NOPE",
            header: "Authorization",
            template: "Bearer {{secret}}",
          },
        },
      },
    ],
    [
      "an MCP server's header value without the secret",
      {
        registers: {
          kind: "mcp",
          port: 5001,
          path: "/mcp",
          auth: {
            env: "DOCLING_API_KEY",
            header: "X-Api-Key",
            template: "key",
          },
        },
      },
    ],
    [
      "an endpoint secret from no variable",
      {
        registers: {
          kind: "openapi",
          port: 5001,
          specPath: "/openapi.json",
          auth: { env: "NOPE", header: "X-Api-Key", template: "{{secret}}" },
        },
      },
    ],
  ])("refuses %s", (_label, change) => {
    expect(() => parseServiceDefinition(withChange(change))).toThrow(
      /definition/,
    )
  })
})

describe("a path in the container", () => {
  const withPath = (path: string) =>
    withChange({
      volumes: [{ name: "v", path }],
      files: { volume: "v", path },
    })

  it.each(["/", "/data", "/data/", "/opt/app-root/src/.cache", "/a@1/b+c_d"])(
    "takes %s",
    (path) => {
      const definition = parseServiceDefinition(withPath(path))
      expect(definition.volumes[0].path).toBe(path)
      expect(definition.files?.path).toBe(path)
    },
  )

  it.each(["", "//", "/a//b", "/a//", "/a b", "/a,b", "/.", "/a/.."])(
    "refuses %j",
    (path) => {
      expect(() => parseServiceDefinition(withPath(path))).toThrow()
    },
  )

  it.each([
    ["letters", `/${"a".repeat(398)}!`],
    ["parts", `/${"a/".repeat(199)}!`],
    ["letters past the limit", `/${"a".repeat(100_000)}!`],
    ["slashes past the limit", `${"/".repeat(100_000)}!`],
  ])("refuses a long path of %s at once", (_what, path) => {
    const started = performance.now()
    expect(() => parseServiceDefinition(withPath(path))).toThrow(
      /absolute path/,
    )
    expect(performance.now() - started).toBeLessThan(100)
  })

  it("trims only the slashes at its end", () => {
    expect(["/", "//", "/a", "/a//", "/a/b/"].map(trimPath)).toEqual([
      "/",
      "/",
      "/a",
      "/a",
      "/a/b",
    ])
  })
})

describe("parsePublish", () => {
  const definition = parseServiceDefinition(BASE)

  it("takes one host port per port, on an IP address", () => {
    expect(
      parsePublish(
        { address: "0.0.0.0", ports: [{ container: 5001, host: 15001 }] },
        definition,
      ),
    ).toEqual({ address: "0.0.0.0", ports: [{ container: 5001, host: 15001 }] })
    expect(
      parsePublish(
        { address: "[::1]", ports: [{ container: 5001, host: 15001 }] },
        definition,
      ).address,
    ).toBe("::1")
  })

  it("takes a port with no host port on the loopback: PCP picks it", () => {
    expect(
      parsePublish(
        { address: "127.0.0.1", ports: [{ container: 5001 }] },
        definition,
      ),
    ).toEqual({ address: "127.0.0.1", ports: [{ container: 5001 }] })
    expect(
      parsePublish(
        { address: "[::1]", ports: [{ container: 5001 }] },
        definition,
      ).ports,
    ).toEqual([{ container: 5001 }])
  })

  it("needs a host port where the network reaches it, and still refuses one named twice", () => {
    expect(() =>
      parsePublish(
        { address: "0.0.0.0", ports: [{ container: 5001 }] },
        definition,
      ),
    ).toThrow(/needs a host port/)
    const two = parseServiceDefinition({
      ...BASE,
      ports: [{ container: 5001 }, { container: 5002 }],
    })
    expect(() =>
      parsePublish(
        {
          address: "127.0.0.1",
          ports: [
            { container: 5001, host: 8000 },
            { container: 5002, host: 8000 },
          ],
        },
        two,
      ),
    ).toThrow(/chosen twice/)
    expect(
      parsePublish(
        {
          address: "127.0.0.1",
          ports: [{ container: 5001, host: 8000 }, { container: 5002 }],
        },
        two,
      ).ports,
    ).toEqual([{ container: 5001, host: 8000 }, { container: 5002 }])
  })

  it.each([
    [
      "a host name",
      { address: "box.example", ports: [{ container: 5001, host: 1 }] },
    ],
    [
      "a shell word",
      { address: "$(id)", ports: [{ container: 5001, host: 1 }] },
    ],
    ["a missing port", { address: "0.0.0.0", ports: [] }],
    [
      "a port the service lacks",
      {
        address: "0.0.0.0",
        ports: [
          { container: 5001, host: 1 },
          { container: 22, host: 2 },
        ],
      },
    ],
  ])("refuses %s", (_label, publish) => {
    expect(() => parsePublish(publish, definition)).toThrow()
  })

  it("reaches a port on every address at the SSH server's own", () => {
    const publish = {
      address: "0.0.0.0",
      ports: [{ container: 5001, host: 15001 }],
    }
    expect(reachUrl(publish, "box.lan", 5001)).toBe("http://box.lan:15001")
    expect(
      reachUrl({ ...publish, address: "127.0.0.1" }, "box.lan", 5001),
    ).toBeNull()
    expect(
      reachUrl({ ...publish, address: "127.0.0.1" }, "127.0.0.1", 5001),
    ).toBe("http://127.0.0.1:15001")
  })

  it("reaches it through the SSH connection at the address the SSH server reaches it at", () => {
    const publish = {
      address: "127.0.0.1",
      ports: [{ container: 5001, host: 15001 }],
    }

    expect(tunnelAddress(publish)).toBe("127.0.0.1")
    expect(tunnelAddress({ ...publish, address: "0.0.0.0" })).toBe("127.0.0.1")
    expect(tunnelAddress({ ...publish, address: "::" })).toBe("::1")
    expect(tunnelAddress({ ...publish, address: "192.168.1.5" })).toBe(
      "192.168.1.5",
    )
    // On another machine's loopback: through the tunnel, never directly.
    expect(serviceOrigin(publish, "box.lan", 5001, "tunnel")).toBe(
      "http://127.0.0.1:15001",
    )
    expect(serviceOrigin(publish, "box.lan", 5001, "direct")).toBeNull()
    expect(
      serviceOrigin({ ...publish, address: "::" }, "box.lan", 5001, "tunnel"),
    ).toBe("http://[::1]:15001")
    expect(serviceOrigin(publish, "box.lan", 9, "tunnel")).toBeNull()
  })
})

describe("checkEnvBindings", () => {
  const definition = parseServiceDefinition(BASE)

  it("needs every required variable bound", () => {
    expect(() => checkEnvBindings({}, definition)).toThrow(/DOCLING_API_KEY/)
    expect(checkEnvBindings({ DOCLING_API_KEY: "s1" }, definition)).toEqual({
      DOCLING_API_KEY: "s1",
    })
  })

  it("needs the variable an MCP server's header sends bound to a secret", () => {
    const mcp = parseServiceDefinition({
      ...BASE,
      env: [{ name: "MCP_TOKEN" }],
      registers: {
        kind: "mcp",
        port: 5001,
        path: "/mcp",
        auth: {
          env: "MCP_TOKEN",
          header: "Authorization",
          template: "Bearer {{secret}}",
        },
      },
    })

    expect(mcp.registers).toEqual({
      kind: "mcp",
      port: 5001,
      path: "/mcp",
      auth: {
        env: "MCP_TOKEN",
        header: "Authorization",
        template: "Bearer {{secret}}",
      },
    })
    // Not required as a variable, but the MCP server sends it.
    expect(() => checkEnvBindings({}, mcp)).toThrow(
      /Choose the secret for MCP_TOKEN: the MCP server sends it in Authorization/,
    )
    expect(checkEnvBindings({ MCP_TOKEN: "s1" }, mcp)).toEqual({
      MCP_TOKEN: "s1",
    })
  })

  it("refuses a variable the service does not have", () => {
    expect(() =>
      checkEnvBindings({ DOCLING_API_KEY: "s1", PATH: "s2" }, definition),
    ).toThrow(/no variable called PATH/)
  })
})

describe("engine commands", () => {
  const definition = parseServiceDefinition({
    ...BASE,
    args: ["--workers", "it's $(id)"],
  })
  const spec = {
    serviceId: "svc1",
    containerName: "pcp-docling",
    definition,
    publish: { address: "0.0.0.0", ports: [{ container: 5001, host: 15001 }] },
    folders: NO_FOLDERS,
  }

  it("runs the image by digest with its label, ports, named volumes and env file", () => {
    const words = runWords("docker", spec)
    expect(words.slice(0, 9)).toEqual([
      "docker",
      "run",
      "--detach",
      "--name",
      "pcp-docling",
      "--label",
      "pcp.service=svc1",
      "--restart",
      "unless-stopped",
    ])
    expect(words).toContain("0.0.0.0:15001:5001")
    expect(words).toContain("pcp-docling-models:/opt/app-root/src/.cache")
    // The image's arguments come after it, never as the engine's options.
    expect(words.slice(-3)).toEqual([
      definition.image,
      "--workers",
      "it's $(id)",
    ])
  })

  it("names no value on the command line: the env file is read from standard input", () => {
    const script = runScript("podman", spec)
    expect(script).toContain('cat > "$f"')
    expect(script).toContain('--env-file "$f"')
    expect(script).toContain("umask 077")
    expect(script).toMatch(/^podman run /m)
    expect(script).toContain(`'it'\\''s $(id)'`)
  })

  it("refuses a container name PCP would not give", () => {
    expect(() =>
      runWords("docker", { ...spec, containerName: "web; rm -rf /" }),
    ).toThrow(/pcp-<name>/)
  })

  it("writes values one a line, and refuses one with a line break", () => {
    expect(
      envFile({ values: { A: "1", B: "two words" }, redact: [] }).toString(),
    ).toBe("A=1\nB=two words\n")
    expect(() =>
      envFile({ values: { A: "x\nB=injected" }, redact: [] }),
    ).toThrow(/line break/)
    expect(() => envFile({ values: { "A B": "x" }, redact: [] })).toThrow()
  })

  it("picks the digest of the image's own repository", () => {
    expect(
      pickDigests(
        JSON.stringify([`ghcr.io/org/app@sha256:${"c".repeat(64)}`]),
        "ghcr.io/org/app:latest",
      ),
    ).toEqual([`ghcr.io/org/app@sha256:${"c".repeat(64)}`])
    expect(
      pickDigests(
        JSON.stringify([`nginx@sha256:${"d".repeat(64)}`]),
        "nginx:1.27",
      ),
    ).toEqual([`nginx@sha256:${"d".repeat(64)}`])
    expect(() => pickDigests("[]", "nginx:1.27")).toThrow(/digest/)
  })
})

describe("an exit's definition (a VPN container)", () => {
  const EXIT: ServiceDefinitionInput = {
    image: `docker.io/qmcgaw/gluetun@${DIGEST}`,
    ports: [{ container: 8888 }],
    env: [
      { name: "VPN_SERVICE_PROVIDER", plain: true, required: true },
      { name: "SERVER_COUNTRIES", plain: true },
      { name: "OPENVPN_PASSWORD" },
    ],
    cap_add: ["NET_ADMIN"],
    devices: ["/dev/net/tun"],
    registers: {
      kind: "exit",
      port: 8888,
      protocol: "http",
      auth: { user_env: "HTTPPROXY_USER", password_env: "HTTPPROXY_PASSWORD" },
    },
  }
  const exit = (change: Record<string, unknown>) => ({ ...EXIT, ...change })

  it("takes NET_ADMIN and /dev/net/tun, and nothing else", () => {
    const definition = parseServiceDefinition(EXIT)
    expect(definition.cap_add).toEqual(["NET_ADMIN"])
    expect(definition.devices).toEqual(["/dev/net/tun"])

    for (const change of [
      { cap_add: ["SYS_ADMIN"] },
      { cap_add: ["ALL"] },
      { cap_add: ["NET_ADMIN", "NET_ADMIN"] },
      { cap_add: ["net_admin"] },
      { devices: ["/dev/sda"] },
      { devices: ["/dev/net/tun:/dev/net/tun"] },
      { devices: ["/dev/net/tun:rwm"] },
      { devices: ["/dev/net/../sda"] },
    ]) {
      expect(() => parseServiceDefinition(exit(change))).toThrow()
    }
  })

  it("gives a capability or a device to an exit's container only", () => {
    expect(() =>
      parseServiceDefinition(withChange({ cap_add: ["NET_ADMIN"] })),
    ).toThrow(/Only an exit's container/)
    expect(() =>
      parseServiceDefinition(withChange({ devices: ["/dev/net/tun"] })),
    ).toThrow(/Only an exit's container/)
  })

  it("keeps the proxy's login out of the variables anyone binds", () => {
    expect(() =>
      parseServiceDefinition(
        exit({
          env: [{ name: "HTTPPROXY_PASSWORD" }],
        }),
      ),
    ).toThrow(/PCP makes itself/)
    expect(() =>
      parseServiceDefinition(
        exit({
          registers: {
            kind: "exit",
            port: 8888,
            protocol: "http",
            auth: { user_env: "P", password_env: "P" },
          },
        }),
      ),
    ).toThrow(/two variables/)
    expect(() =>
      parseServiceDefinition(
        exit({
          registers: { kind: "exit", port: 9999, protocol: "socks4" },
        }),
      ),
    ).toThrow()
  })

  it("is published on the SSH server's loopback only", () => {
    const definition = parseServiceDefinition(EXIT)
    const ports = [{ container: 8888, host: 18888 }]

    expect(parsePublish({ address: "127.0.0.1", ports }, definition)).toEqual({
      address: "127.0.0.1",
      ports,
    })
    for (const address of ["0.0.0.0", "::", "::1", "127.0.0.2", "10.0.0.5"]) {
      expect(() => parsePublish({ address, ports }, definition)).toThrow(
        /127\.0\.0\.1 only/,
      )
    }
  })

  it("passes the capability and the device to the engine as their own words", () => {
    const words = runWords("docker", {
      serviceId: "svc1",
      containerName: "pcp-vpn",
      folders: NO_FOLDERS,
      definition: parseServiceDefinition(EXIT),
      publish: {
        address: "127.0.0.1",
        ports: [{ container: 8888, host: 18888 }],
      },
    })
    const image = words.indexOf(`docker.io/qmcgaw/gluetun@${DIGEST}`)
    expect(words.indexOf("--cap-add")).toBeLessThan(image)
    expect(words[words.indexOf("--cap-add") + 1]).toBe("NET_ADMIN")
    expect(words[words.indexOf("--device") + 1]).toBe("/dev/net/tun")
    expect(words).toContain("127.0.0.1:18888:8888")
    expect(words).not.toContain("--privileged")

    // Refused by the engine's own check too, whatever got past the schema.
    const forged = {
      ...parseServiceDefinition(EXIT),
      cap_add: ["SYS_ADMIN"],
    } as unknown as ReturnType<typeof parseServiceDefinition>
    expect(() =>
      runWords("docker", {
        serviceId: "svc1",
        containerName: "pcp-vpn",
        folders: NO_FOLDERS,
        definition: forged,
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 8888, host: 1 }],
        },
      }),
    ).toThrow(/does not give a container SYS_ADMIN/)
  })

  it("takes typed values for its plain variables only, one plain line each", () => {
    const definition = parseServiceDefinition(EXIT)

    expect(
      checkPlainValues(
        { VPN_SERVICE_PROVIDER: " mullvad ", SERVER_COUNTRIES: "" },
        definition,
      ),
    ).toEqual({ VPN_SERVICE_PROVIDER: "mullvad" })
    expect(() =>
      checkPlainValues({ OPENVPN_PASSWORD: "hunter2" }, definition),
    ).toThrow(/takes a secret/)
    expect(() => checkPlainValues({ NOPE: "x" }, definition)).toThrow(
      /no variable called NOPE/,
    )
    expect(() =>
      checkPlainValues({ SERVER_COUNTRIES: "Sweden\nX=1" }, definition),
    ).toThrow(/one line/)
    expect(() =>
      checkPlainValues({ SERVER_COUNTRIES: "Swe\u200bden" }, definition),
    ).toThrow(/one line/)

    // A required plain variable is met by a typed value, or a secret.
    expect(() => checkEnvBindings({}, definition)).toThrow(
      /Type the value for VPN_SERVICE_PROVIDER/,
    )
    expect(
      checkEnvBindings({}, definition, { VPN_SERVICE_PROVIDER: "mullvad" }),
    ).toEqual({})
  })
})

describe("a definition built from a repository", () => {
  const BUILD = {
    repository: "kaperkunde/docs-server",
    commit: "a".repeat(40),
    containerfile: "deploy/Containerfile",
  }

  function built(change: Record<string, unknown> = {}) {
    const rest = Object.fromEntries(
      Object.entries(BASE).filter(
        ([key]) => key !== "image" && key !== "source",
      ),
    )
    return { ...rest, build: { ...BUILD, ...change } }
  }

  it("takes a repository at a full commit, with the context and arguments defaulted", () => {
    const definition = parseServiceDefinition(built())
    expect(definition.build).toEqual({
      ...BUILD,
      context: ".",
      args: [],
    })
    expect(definition.image).toBeUndefined()
  })

  it.each([
    [{ commit: "main" }, /40 hex digits/],
    [{ commit: "A".repeat(40) }, /40 hex digits/],
    [{ repository: "kaperkunde" }, /owner\/name/],
    [{ repository: "kaperkunde/.." }, /owner\/name/],
    [{ containerfile: "../Containerfile" }, /Containerfile's path/],
    [{ containerfile: "/etc/passwd" }, /Containerfile's path/],
    [{ containerfile: "-f" }, /Containerfile's path/],
    [{ context: "app/../.." }, /build's folder/],
    [{ args: [{ name: "X", value: "a\nb" }] }, /one line/],
    [{ args: [{ name: "1X", value: "a" }] }, /variable's name/],
  ])("refuses %j", (change, message) => {
    expect(() => parseServiceDefinition(built(change))).toThrow(message)
  })

  it("updates from a commit, not a tag, and runs only the image PCP built", () => {
    expect(() =>
      parseServiceDefinition({ ...built(), source: "ghcr.io/x/y:latest" }),
    ).toThrow(/leave source out/)
    expect(() =>
      parseServiceDefinition({ ...built(), image: BASE.image }),
    ).toThrow(/leave image out/)
    expect(
      parseServiceDefinition({
        ...built(),
        image: `localhost/pcp-docs-server@${DIGEST}`,
      }).image,
    ).toBe(`localhost/pcp-docs-server@${DIGEST}`)
    // A built image is never one to pull.
    expect(() =>
      parseServiceDefinition(
        withChange({
          image: `localhost/pcp-docs-server@${DIGEST}`,
          source: undefined,
        }),
      ),
    ).toThrow(/comes with its build/)
    const noImage = Object.fromEntries(
      Object.entries(BASE).filter(([key]) => key !== "image"),
    )
    expect(() => parseServiceDefinition(noImage)).toThrow(/pinned by digest/)
  })

  it("builds in a folder of its own, every word quoted, and runs the image by its id", () => {
    const definition = parseServiceDefinition(
      built({ args: [{ name: "GREETING", value: "it's $(id)" }] }),
    )
    const script = buildScript("podman", definition.build!)

    expect(script).toContain("d=$(mktemp -d)")
    expect(script).toContain(`trap 'rm -rf "$d"' EXIT`)
    expect(script).toContain(
      `https://codeload.github.com/kaperkunde/docs-server/tar.gz/${"a".repeat(40)}`,
    )
    expect(script).toContain("--proto '=https'")
    expect(script).toContain(
      `podman build --file "$f"/Containerfile --iidfile "$d/iid" --tag localhost/pcp-docs-server:aaaaaaaaaaaa --build-arg 'GREETING=it'\\''s $(id)' "$c"`,
    )
    expect(
      runWords("docker", {
        serviceId: "s1",
        containerName: "pcp-docs",
        folders: NO_FOLDERS,
        definition: {
          ...definition,
          image: `localhost/pcp-docs-server@${DIGEST}`,
        },
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 5001, host: 5001 }],
        },
      }),
    ).toContain(DIGEST)
    expect(runReference(`localhost/pcp-docs-server@${DIGEST}`)).toBe(DIGEST)
    expect(runReference(BASE.image!)).toBe(BASE.image)
  })
})

describe("a service that signs in to an account (format 6)", () => {
  const SIGNIN = {
    style: "paste_code",
    status: { tool: "login_status", signed_in: "signed_in", who: "email" },
    start: { tool: "login_start", url: "url", expires: "expires_at" },
    finish: { tool: "login_finish", argument: "code" },
  }
  const SESSIONS = withChange({
    registers: {
      kind: "mcp",
      port: 5001,
      path: "/mcp",
      auth: {
        env: "DOCLING_API_KEY",
        header: "Authorization",
        template: "Bearer {{secret}}",
      },
    },
    signin: SIGNIN,
  })

  it("takes the three tools and the fields their answers carry", () => {
    expect(parseServiceDefinition(SESSIONS).signin).toEqual(SIGNIN)
    // `who` and `expires` may be left out.
    expect(
      parseServiceDefinition(
        withChange({
          signin: {
            ...SIGNIN,
            status: { tool: "login_status", signed_in: "signed_in" },
            start: { tool: "login_start", url: "url" },
          },
        }),
      ).signin?.start,
    ).toEqual({ tool: "login_start", url: "url" })
  })

  it("checks every name against its pattern, and nothing more", () => {
    for (const signin of [
      { ...SIGNIN, style: "oauth" },
      { ...SIGNIN, status: { ...SIGNIN.status, tool: "login status" } },
      { ...SIGNIN, start: { ...SIGNIN.start, url: "result.url" } },
      { ...SIGNIN, finish: { ...SIGNIN.finish, argument: "1code" } },
      { ...SIGNIN, finish: { ...SIGNIN.finish, extra: "x" } },
      { ...SIGNIN, more: true },
    ]) {
      expect(() => parseServiceDefinition(withChange({ signin }))).toThrowError(
        /definition/,
      )
    }
  })

  it("signs in through tools of what it registers, the finish a tool of its own", () => {
    expect(() =>
      parseServiceDefinition(
        withChange({ registers: { kind: "none" }, signin: SIGNIN }),
      ),
    ).toThrowError(/registers kind mcp or openapi/)
    expect(() =>
      parseServiceDefinition(
        withChange({
          signin: {
            ...SIGNIN,
            finish: { tool: "login_start", argument: "code" },
          },
        }),
      ),
    ).toThrowError(/finish is a tool of its own/)
  })
})

describe("the variables that take PCP's address and token (pcp, format 9)", () => {
  const KEY = { name: "DOCLING_API_KEY", required: true }
  const ADDRESS = { name: "PCP_URL", pcp: "address" }
  const TOKEN = { name: "PCP_TOKEN", pcp: "token" }
  const read = (env: unknown[]) => parseServiceDefinition(withChange({ env }))

  it("are one of each, and need nothing chosen", () => {
    const definition = read([KEY, ADDRESS, TOKEN])

    expect(pcpEnv(definition)).toEqual({
      address: "PCP_URL",
      token: "PCP_TOKEN",
    })
    expect(checkEnvBindings({ DOCLING_API_KEY: "s1" }, definition)).toEqual({
      DOCLING_API_KEY: "s1",
    })
    expect(pcpEnv(parseServiceDefinition(BASE))).toBeNull()
    expect(parseServiceDefinition(BASE).env[0]).not.toHaveProperty("pcp")

    for (const env of [
      [KEY, ADDRESS],
      [KEY, TOKEN],
      [KEY, ADDRESS, TOKEN, { name: "SECOND", pcp: "token" }],
      [KEY, ADDRESS, { ...TOKEN, pcp: "secret" }],
    ]) {
      expect(() => read(env)).toThrow()
    }
  })

  it("have nothing else, and are never the header of what it registers", () => {
    for (const extra of [
      { plain: true },
      { value: "x" },
      { required: true },
      { generated: true },
    ]) {
      expect(() => read([KEY, ADDRESS, { ...TOKEN, ...extra }])).toThrow()
    }
    expect(() =>
      read([{ name: "DOCLING_API_KEY", pcp: "token" }, ADDRESS]),
    ).toThrow()
  })
})

describe("a variable PCP makes a value for (generated, format 6)", () => {
  it("takes true or a recipe within bounds", () => {
    const definition = parseServiceDefinition(
      withChange({
        env: [
          { name: "DOCLING_API_KEY", required: true, generated: true },
          { name: "OTHER", generated: { length: 64, symbols: true } },
        ],
      }),
    )
    expect(definition.env.map((entry) => entry.generated)).toEqual([
      true,
      { length: 64, symbols: true },
    ])
    // Left out, it stays out: an older PCP's documents do not change.
    expect(parseServiceDefinition(BASE).env[0]).not.toHaveProperty("generated")

    for (const generated of [false, { length: 8 }, { length: 4096 }, "yes"]) {
      expect(() =>
        parseServiceDefinition(
          withChange({ env: [{ name: "DOCLING_API_KEY", generated }] }),
        ),
      ).toThrowError(/definition/)
    }
  })

  it("has no typed or fixed value besides", () => {
    for (const extra of [{ plain: true }, { value: "x" }]) {
      expect(() =>
        parseServiceDefinition(
          withChange({
            env: [{ name: "DOCLING_API_KEY", generated: true, ...extra }],
          }),
        ),
      ).toThrowError(/made by PCP/)
    }
  })

  it("needs no secret chosen, also where the header sends it", () => {
    const definition = parseServiceDefinition(
      withChange({
        env: [{ name: "DOCLING_API_KEY", required: true, generated: true }],
      }),
    )
    expect(checkEnvBindings({}, definition)).toEqual({})
    // The owner may still choose one of theirs for it.
    expect(checkEnvBindings({ DOCLING_API_KEY: "s1" }, definition)).toEqual({
      DOCLING_API_KEY: "s1",
    })
  })
})
