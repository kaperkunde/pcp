"use client"

import { useFeatures } from "@/components/features-context"

/**
 * "Move files by link"'s words, without the public links where this PCP
 * makes none (lib/core/edition.ts): the links to the assistant's own
 * computer and the upload page stay.
 */
export function ShareFilesWords({
  part,
  text,
}: {
  part: "caption" | "detail"
  text: string
}) {
  const { fileSharing, publishedPages } = useFeatures()

  if (fileSharing && publishedPages) {
    return text
  }

  return part === "caption"
    ? "Links its own computer downloads a kept file from or uploads one to, and a page where you upload files from your phone."
    : text.slice(0, text.indexOf(" From a store it can also"))
}
