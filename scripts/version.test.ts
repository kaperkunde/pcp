import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import { bump, devBuild, leadsDevelop, nextRelease } from "./version.mjs"

describe("nextRelease", () => {
  it("releases the package version when nothing has been released", () => {
    expect(nextRelease("0.1.0", [])).toBe("0.1.0")
  })

  it("raises the patch of the latest release", () => {
    expect(nextRelease("0.1.0", ["v0.1.0"])).toBe("0.1.1")
    expect(nextRelease("0.1.0", ["v0.1.0", "v0.1.1", "v0.1.2"])).toBe("0.1.3")
  })

  it("orders releases by number, not by text", () => {
    expect(nextRelease("0.1.0", ["v0.1.10", "v0.1.9", "v0.1.2"])).toBe("0.1.11")
  })

  it("releases a manual bump as written", () => {
    expect(nextRelease("0.2.0", ["v0.1.0", "v0.1.4"])).toBe("0.2.0")
    expect(nextRelease("1.0.0", ["v0.9.12"])).toBe("1.0.0")
  })

  it("continues from the bump once it is released", () => {
    expect(nextRelease("0.2.0", ["v0.1.4", "v0.2.0"])).toBe("0.2.1")
  })

  it("ignores tags that are not releases", () => {
    expect(
      nextRelease("0.1.0", ["v0.1.0", "v2", "v9.9.9-rc.1", "latest", "1.0.0"]),
    ).toBe("0.1.1")
  })

  it("ignores develop's builds", () => {
    expect(nextRelease("0.1.0", ["v0.1.0", "v0.1.1-dev.7"])).toBe("0.1.1")
  })

  it("refuses a package version that is not MAJOR.MINOR.PATCH", () => {
    expect(() => nextRelease("0.1.0.0", [])).toThrow()
  })
})

describe("devBuild", () => {
  it("is the next release with the build's number", () => {
    expect(devBuild("0.4.2", ["v0.4.1", "v0.4.2"], "57")).toBe("0.4.3-dev.57")
    expect(devBuild("0.5.0", ["v0.4.2", "v0.4.3-dev.57"], "58")).toBe(
      "0.5.0-dev.58",
    )
  })

  it("refuses a build number that is not one", () => {
    for (const run of ["", "0", "07", "1.2", "x", "1234567890"]) {
      expect(() => devBuild("0.4.2", [], run)).toThrow()
    }
  })
})

describe("leadsDevelop", () => {
  it("is a release later than every build of develop", () => {
    // 0.4.3-dev.1 was the only build when 0.4.3 was released: the develop
    // channel's latest is 0.4.3, and its image tag has to say so.
    expect(leadsDevelop("0.4.3", ["v0.4.2", "v0.4.3-dev.1", "v0.4.3"])).toBe(
      true,
    )
    expect(leadsDevelop("0.4.4", ["v0.4.3", "v0.4.4-dev.12"])).toBe(true)
    expect(leadsDevelop("0.4.4", ["v0.4.3-dev.9", "v0.4.4-dev.10"])).toBe(true)
    expect(leadsDevelop("0.1.0", [])).toBe(true)
  })

  it("is not when develop is already building a later release", () => {
    // A MINOR bump on develop that main has not merged yet.
    expect(leadsDevelop("0.4.4", ["v0.4.4-dev.12", "v0.5.0-dev.13"])).toBe(
      false,
    )
    expect(leadsDevelop("0.4.4", ["v0.4.5-dev.1"])).toBe(false)
  })

  it("ignores tags that are not builds of develop", () => {
    expect(
      leadsDevelop("0.4.4", ["v9.9.9-rc.1", "9.9.9-dev.1", "v9.9-dev.1"]),
    ).toBe(true)
  })

  it("refuses a version that is not a release", () => {
    expect(() => leadsDevelop("0.4.4-dev.1", [])).toThrow()
  })
})

// The develop channel installs the image's `develop` tag (install.sh,
// docker-compose.yaml with PCP_TAG=develop), and PCP's update check on that
// channel offers the latest version among the releases and develop's builds
// (lib/core/updates/release.ts). So a release that is later than every build
// moves the `develop` tag too; otherwise the channel is offered the release
// and pulls the build it already runs, until develop is pushed again.
describe("the develop tag", () => {
  type Workflow = {
    on: { workflow_call?: { inputs: Record<string, { type: string }> } }
    jobs: Record<
      string,
      {
        outputs?: Record<string, string>
        with?: Record<string, unknown>
        steps?: { id?: string; run?: string }[]
      }
    >
  }
  const workflow = (name: string) =>
    parse(
      readFileSync(
        path.resolve(__dirname, "..", ".github", "workflows", name),
        "utf8",
      ),
    ) as Workflow

  it("moves with a release that leads develop's builds", () => {
    const release = workflow("release.yml")
    const step = release.jobs.release!.steps!.find((s) =>
      s.run?.includes("scripts/version.mjs leads"),
    )

    expect(step?.id).toBeTruthy()
    expect(release.jobs.release!.outputs?.develop).toContain(
      `steps.${step!.id}.outputs`,
    )
    expect(release.jobs.image!.with).toMatchObject({
      "channel-tag": "latest",
      "develop-tag": "${{ needs.release.outputs.develop == 'true' }}",
    })
  })

  // The step that joins the platforms and sets the tags, run with a docker
  // that only notes what it is asked.
  const join = (env: Record<string, string>) => {
    const script = workflow("build-images.yml").jobs.image!.steps!.find(
      (s) => s.id === "lists",
    )!.run!
    const dir = mkdtempSync(path.join(tmpdir(), "pcp-join-"))
    try {
      writeFileSync(
        path.join(dir, "docker"),
        `#!/usr/bin/env bash
echo "$*" >> "$RUNNER_TEMP/calls"
while [ "$1" != --metadata-file ]; do shift; done
echo '{"containerimage.descriptor":{"digest":"sha256:list"}}' > "$2"
`,
        { mode: 0o755 },
      )
      writeFileSync(path.join(dir, "calls"), "")
      writeFileSync(path.join(dir, "output"), "")
      const { status } = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: path.join(dir, "output"),
          IMAGE: "r/pcp",
          VERSION: "1.2.3",
          CHANNEL_TAG: "latest",
          DEVELOP_TAG: "false",
          ...env,
        },
      })
      const calls = readFileSync(path.join(dir, "calls"), "utf8")
      return {
        status,
        output: readFileSync(path.join(dir, "output"), "utf8"),
        lists: calls
          .split("\n")
          .filter(Boolean)
          .map((call) => ({
            tags: [...call.matchAll(/--tag (\S+)/g)].map((m) => m[1]),
            from: call.match(/\S+@sha256:\S+/g),
          })),
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const sha = (digit: string) => `sha256:${digit.repeat(64)}`
  const digests = {
    PCP_AMD64: sha("1"),
    PCP_ARM64: sha("2"),
    HOSTED_AMD64: sha("3"),
    HOSTED_ARM64: sha("4"),
    SANDBOX_AMD64: sha("5"),
    SANDBOX_ARM64: sha("6"),
  }
  const ready = ["bash", "jq"].every(
    (name) => spawnSync(name, ["--version"]).status === 0,
  )

  it.skipIf(!ready)(
    "is set on every image when asked, beside the channel's",
    () => {
      const inputs = workflow("build-images.yml").on.workflow_call?.inputs
      expect(inputs?.["develop-tag"]?.type).toBe("boolean")

      const asked = join({ ...digests, DEVELOP_TAG: "true" })
      expect(asked.status).toBe(0)
      expect(asked.lists).toEqual([
        {
          tags: ["r/pcp:1.2.3", "r/pcp:latest", "r/pcp:develop"],
          from: [`r/pcp@${sha("1")}`, `r/pcp@${sha("2")}`],
        },
        {
          tags: [
            "r/pcp:1.2.3-hosted",
            "r/pcp:latest-hosted",
            "r/pcp:develop-hosted",
          ],
          from: [`r/pcp@${sha("3")}`, `r/pcp@${sha("4")}`],
        },
        {
          tags: [
            "r/pcp-sandbox:1.2.3",
            "r/pcp-sandbox:latest",
            "r/pcp-sandbox:develop",
          ],
          from: [`r/pcp-sandbox@${sha("5")}`, `r/pcp-sandbox@${sha("6")}`],
        },
      ])
      expect(asked.output).toBe(
        "pcp=sha256:list\nhosted=sha256:list\nsandbox=sha256:list\n",
      )

      const not = join(digests)
      expect(not.lists.flatMap((l) => l.tags).join()).not.toContain(":develop")
    },
  )

  it.skipIf(!ready)("moves no tag while a platform's image is missing", () => {
    const missing = join({ ...digests, SANDBOX_ARM64: "" })
    expect(missing.status).toBe(1)
    expect(missing.lists).toEqual([])
  })

  it("is the channel's own tag for a build of develop", () => {
    const develop = workflow("develop.yml")

    expect(develop.jobs.image!.with).toMatchObject({
      "channel-tag": "develop",
    })
    expect(develop.jobs.image!.with?.["develop-tag"]).toBeUndefined()
  })
})

describe("bump", () => {
  it("raises minor and resets patch", () => {
    expect(bump("0.1.7", "minor")).toBe("0.2.0")
  })

  it("raises major and resets the rest", () => {
    expect(bump("0.4.3", "major")).toBe("1.0.0")
  })

  it("leaves patch to the release workflow", () => {
    expect(() => bump("0.1.0", "patch")).toThrow(/release workflow/)
    expect(() => bump("0.1.0", "huge")).toThrow()
  })
})
