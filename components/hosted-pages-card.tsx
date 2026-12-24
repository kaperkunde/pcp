"use client"

import { useState, useTransition } from "react"

import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import { List, ListSection } from "@kaperkunde/ui/list"
import { LocalDate } from "@/components/local-date"
import { removePageAction } from "@/lib/actions/pages"
import type { PageView } from "@/lib/core/pages/pages"

/**
 * The web pages assistants published (publish_page), each with its link and
 * the way to take it down.
 */
export function HostedPagesCard({ pages }: { pages: PageView[] }) {
  return (
    <ListSection
      title="Published pages"
      description="Web pages your assistants published from a store. Anyone with a page's link can open it, without signing in."
      footer="A page is a copy of the files as they were. Exports do not carry pages, and a restore removes them."
      data-testid="published-pages"
    >
      <List as="ul">
        {pages.map((page) => (
          <PageRow key={page.id} page={page} />
        ))}
      </List>
    </ListSection>
  )
}

function PageRow({ page }: { page: PageView }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <a
            href={page.href}
            target="_blank"
            rel="noreferrer"
            className="break-words text-primary hover:underline"
          >
            {page.title}
          </a>
          {page.live ? null : <Badge variant="warning">Off</Badge>}
        </span>
        <span className="text-xs break-words text-muted-foreground">
          {page.token} · {page.files === 1 ? "1 file" : `${page.files} files`} ·
          published <LocalDate value={page.createdAt} />
          {page.expiresAt ? (
            <>
              {" "}
              · until <LocalDate value={page.expiresAt} />
            </>
          ) : null}
          {page.live
            ? null
            : " · its token was revoked, or may no longer move files by link"}
        </span>
      </span>
      <Button
        variant="secondary"
        size="sm"
        disabled={pending}
        onClick={() => {
          if (
            !window.confirm(
              `Remove the page ${page.title}? Its link stops working for everyone.`,
            )
          ) {
            return
          }

          startTransition(async () => {
            const result = await removePageAction(page.id)
            setError(result.status === "error" ? result.error : null)
          })
        }}
      >
        Remove
      </Button>
      <FormError error={error} className="basis-full" />
    </li>
  )
}
