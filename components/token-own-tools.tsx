import { Badge } from "@kaperkunde/ui/badge"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { List, ListSection } from "@kaperkunde/ui/list"
import { PROGRAM_TOOL_GROUPS } from "@/lib/core/constants"
import type { OwnToolReach } from "@/lib/core/own-tool-reach"

/**
 * PCP's own data tools on a token's page, read-only: whether the token can
 * call each, and so whether its programs can (lib/core/own-tool-reach.ts
 * works it out by the gateway's rules). Folded: it follows from Reaches and
 * Can also, which are where the owner changes it.
 */
export function TokenOwnTools({ tools }: { tools: OwnToolReach[] }) {
  const can = tools.filter((tool) => tool.canCall).length
  const groups = Object.entries(PROGRAM_TOOL_GROUPS)
    .map(([group, title]) => ({
      title,
      tools: tools.filter((tool) => tool.group === group),
    }))
    .filter((group) => group.tools.length > 0)

  return (
    <ListSection
      title="PCP's own tools"
      description="What it can call of PCP's own tools, and so what its programs (Run code, and the wrappers it uses) can call, at the same levels. Reaches and Can also decide it."
    >
      <List>
        <Disclosure
          inList
          title={`Can call ${can} of ${tools.length}`}
          description="Web, files in stores, images and documents"
          contentClassName="gap-0 p-0"
        >
          {groups.map((group) => (
            <section
              key={group.title}
              aria-label={group.title}
              className="flex flex-col border-t border-separator"
            >
              <h3 className="m-0 px-4 pt-3 pb-1 text-xs font-semibold text-muted-foreground">
                {group.title}
              </h3>
              <ul className="m-0 flex list-none flex-col divide-y divide-separator p-0">
                {group.tools.map((tool) => (
                  <li
                    key={tool.name}
                    aria-label={tool.label}
                    className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
                  >
                    <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
                      <span className="text-sm">{tool.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {tool.note}
                      </span>
                    </span>
                    <code className="text-xs text-muted-foreground">
                      {tool.name}
                    </code>
                    <Badge variant={tool.canCall ? "default" : "secondary"}>
                      {tool.canCall ? "Can call" : "Can't call"}
                    </Badge>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </Disclosure>
      </List>
    </ListSection>
  )
}
