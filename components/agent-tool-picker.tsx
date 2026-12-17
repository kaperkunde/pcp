"use client"

import { useId, useState } from "react"

import { Checkbox, Input } from "@kaperkunde/ui/input"

/**
 * The tools of your AI agent as a list of boxes by server, with a search
 * box above it (#251): typing hides every tool whose name, server or
 * description does not have each word typed. Hidden boxes stay in the
 * form, so a search never takes a tool away on save.
 */

export type PickerServer = {
  serverId: string
  serverName: string
  slug: string
  /** False for a server that is switched off. */
  enabled?: boolean
  tools: Array<{ name: string; title: string | null; description?: string }>
}

function matches(words: string[], ...texts: Array<string | null | undefined>) {
  const text = texts.filter(Boolean).join(" ").toLowerCase()
  return words.every((word) => text.includes(word))
}

export function AgentToolPicker({
  servers,
  picked,
  locked = [],
  name = "tool",
  lockedNote = "it has this",
}: {
  servers: PickerServer[]
  /** "<server id>/<tool>" of the boxes ticked to start with. */
  picked: string[]
  /** Ticked and not to be changed here. */
  locked?: string[]
  name?: string
  lockedNote?: string
}) {
  const [query, setQuery] = useState("")
  const searchId = useId()
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const ticked = new Set(picked)
  const fixed = new Set(locked)
  const visibleOf = (server: PickerServer) =>
    new Set(
      server.tools
        .filter((tool) =>
          matches(
            words,
            tool.name,
            tool.title,
            tool.description,
            server.serverName,
            server.slug,
            `${server.slug}/${tool.name}`,
          ),
        )
        .map((tool) => tool.name),
    )
  const visible = servers.map(visibleOf)
  const shown = visible.reduce((sum, names) => sum + names.size, 0)

  const groups = servers.map((server, index) => {
    const showing = visible[index]!

    return (
      <details
        key={server.serverId}
        className="rounded-lg bg-secondary/40 px-3 py-2"
        hidden={showing.size === 0}
        open={
          words.length > 0 ||
          server.tools.some((tool) =>
            ticked.has(`${server.serverId}/${tool.name}`),
          )
        }
      >
        <summary className="cursor-pointer text-sm font-medium">
          {server.serverName}{" "}
          <code className="text-xs text-muted-foreground">{server.slug}</code>
          {server.enabled === false ? (
            <span className="text-xs text-muted-foreground">
              {" "}
              · switched off
            </span>
          ) : null}
        </summary>
        <div className="mt-2 flex flex-col gap-1.5">
          {server.tools.map((tool) => {
            const key = `${server.serverId}/${tool.name}`
            const isFixed = fixed.has(key)

            return (
              <label
                key={tool.name}
                hidden={!showing.has(tool.name)}
                className="flex cursor-pointer items-center gap-2 text-sm"
              >
                <Checkbox
                  name={isFixed ? undefined : name}
                  value={key}
                  defaultChecked={isFixed || ticked.has(key)}
                  disabled={isFixed}
                  aria-label={`${server.slug}/${tool.name}`}
                />
                <code className="text-[13px] break-all">{tool.name}</code>
                {tool.title ? (
                  <span className="text-xs text-muted-foreground">
                    {tool.title}
                  </span>
                ) : null}
                {isFixed ? (
                  <span className="text-xs text-muted-foreground">
                    · {lockedNote}
                  </span>
                ) : null}
              </label>
            )
          })}
        </div>
      </details>
    )
  })

  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={searchId} className="sr-only">
        Search tools
      </label>
      <Input
        id={searchId}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search tools by name, server or description"
        autoComplete="off"
        onKeyDown={(event) => {
          // Enter in the search box searches; it never saves the form.
          if (event.key === "Enter") event.preventDefault()
        }}
      />
      {groups}
      {words.length > 0 && shown === 0 ? (
        <p className="text-sm text-muted-foreground" role="status">
          No tool matches “{query.trim()}”.
        </p>
      ) : null}
    </div>
  )
}
