/**
 * What the assistant said a request is for: its own words, said to be so
 * and apart from PCP's lines, since it can be wrong or misled.
 */
export function PermissionWhy({ why }: { why: string }) {
  return (
    <figure
      className="flex flex-col gap-1 border-l-2 border-separator pl-3"
      data-testid="permission-why"
    >
      <figcaption className="text-xs text-muted-foreground">
        Why, in the assistant&apos;s words
      </figcaption>
      <blockquote className="break-words">{why}</blockquote>
    </figure>
  )
}
