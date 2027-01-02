import type { ReactNode } from "react"

import { Switch, SwitchRow } from "@kaperkunde/ui/switch"

import { ShareFilesWords } from "@/components/share-files-words"

/**
 * What a token may do besides running its tools: each is a form field of
 * the same name (`on` when ticked), read by createTokenAction,
 * updateTokenAction and the sign-in consent.
 */
export type TokenOption =
  | "keepMemories"
  | "webFetch"
  | "runCode"
  | "shareFiles"
  | "manageEndpoints"
  | "manageWrappers"

export const TOKEN_OPTION_NAMES: readonly TokenOption[] = [
  "keepMemories",
  "webFetch",
  "runCode",
  "shareFiles",
  "manageEndpoints",
  "manageWrappers",
]

/**
 * Each option's words: `label` and `caption` for a row on the assistant's
 * pages and in the connect dialog; `ask` and `detail` for the consent page,
 * where an app asks to sign in and the owner reads the whole of it.
 */
export const TOKEN_OPTIONS: Record<
  TokenOption,
  { label: string; caption: string; ask: string; detail: string }
> = {
  keepMemories: {
    label: "Keep memories",
    caption:
      "Its own notes between conversations. Sharing one with every assistant still asks you.",
    ask: "Let an assistant with this token keep memories",
    detail:
      "It can keep notes for itself between conversations, and read the memories you share with all your assistants. In a group, it also reads and changes those the group keeps, without asking. To share one of its own, or change a shared one, it has to ask you, and you see the whole text first. You can read, edit and delete every memory under Memories. At first it also offers to move the memories its app keeps elsewhere into PCP, asking you before it moves them and again before it deletes the originals.",
  },
  webFetch: {
    label: "Read web pages",
    caption: "Each new site asks you the first time. Never with your secrets.",
    ask: "Let an assistant with this token fetch web pages",
    detail:
      "It gets a web_fetch tool that reads public web pages (as Markdown) and can send other requests. You decide per method and per site on the token's page; a site it has not reached before asks you first unless you allow that method everywhere. It never sends your secrets, and never reaches addresses on your own network.",
  },
  runCode: {
    label: "Run code",
    caption:
      "Short programs inside PCP that call the tools this token can call, at their levels, so long answers never pass through the assistant.",
    ask: "Let an assistant with this token run code that calls its tools",
    detail:
      "It gets run_read, run_write and run_destructive (each calling tools up to its tier): a short JavaScript program, run inside PCP, that calls this token's tools and filters or passes on what they answer, so large answers never have to pass through the assistant. Every call follows the token's levels: a tool that asks you first stops the program until you answer, and a blocked tool stays blocked. The program reaches nothing else: no network, no files, and never your secrets.",
  },
  shareFiles: {
    label: "Move files by link",
    caption:
      "Links its own computer downloads a kept file from or uploads one to, a page where you upload files from your phone, and public links to a store's files and web pages.",
    ask: "Let an assistant with this token move files to and from its own computer by link, and ask you to upload files",
    detail:
      "It gets share_result and receive_file: a link its own computer (a sandbox, a terminal) downloads a file PCP keeps for it from, such as a browser download or a mail attachment, or uploads a file to, which it can then attach or upload through its tools. It also gets create_upload_link: a page it gives you a link to, where you upload files from your phone or computer (a photo, a scan, a file you dropped into the chat) for it to attach or send on. In ChatGPT it also gets import_file, which takes a file you attached to the conversation into PCP. The file's bytes never pass through the assistant. Each link is for this token alone, works for an hour (an upload page for a quarter of an hour once the first file arrives, or until you tap Done), and whoever has the link can use it in that time. From a store it can also share a file (share_file, at most a week) or publish a web page (publish_page) by a public link, at that store's levels, which ask you first unless you allow them; a page stays until you remove it on the Files page, and it can list the pages it published, with their links (list_pages).",
  },
  manageEndpoints: {
    label: "Manage API endpoints",
    caption:
      "Read endpoints, and change one it proposed. It sees your secrets' names, never their values.",
    ask: "Let an assistant with this token read and change API endpoints",
    detail:
      "It can read an endpoint, and edit one it proposed while that sends no secret and reaches public addresses only. Once it sends a secret, or you allow private addresses, the endpoint is yours: it can only read it and turn read-only on. A change it makes to its own switches the endpoint off until you enable it again. It sees the names of your secrets and what uses each, so it can name one when it proposes an endpoint, but never their values, and it can never change a secret. Leave this off unless the assistant needs it.",
  },
  manageWrappers: {
    label: "Propose wrappers",
    caption:
      "Simpler tools on top of your other tools. You read every program first.",
    ask: "Let an assistant with this token propose wrappers",
    detail:
      "A wrapper is a set of tools the assistant writes over your other tools: short programs that make a long-winded server simpler to use, and can put one of your secrets where an API wants it in its arguments. You read every program and decide; nothing changes until you agree, and a wrapper never reaches a tool the calling token could not.",
  },
}

/**
 * "Search the web": web_search for the token (gateway.ts), with the owner's
 * provider. Not a TokenOption: it is the form field `builtinTools` with the
 * value `web_search` (api_token.builtin_tools, program-tools.ts), read by
 * createTokenAction, updateTokenAction and the sign-in consent.
 */
export const SEARCH_THE_WEB = {
  label: "Search the web",
  caption:
    "Gives it web_search, with the provider you chose on Settings → Web search. Each search counts against your allowance there.",
  ask: "Let an assistant with this token search the web",
  detail:
    "It gets a web_search tool that searches with the provider you chose on Settings → Web search, and its programs can call it too. Each search counts against your allowance at that provider. With this on, a token may reach no server at all: one that only searches.",
} as const

/** "Search the web" as a row of a List, the switch at the right. */
export function SearchTheWebRow({
  id,
  defaultChecked = false,
}: {
  id: string
  defaultChecked?: boolean
}) {
  return (
    <SwitchRow
      id={id}
      name="builtinTools"
      value="web_search"
      label={SEARCH_THE_WEB.label}
      description={SEARCH_THE_WEB.caption}
      defaultChecked={defaultChecked}
    />
  )
}

/** "Search the web" with the whole explanation, for the consent page. */
export function SearchTheWebField({
  id,
  defaultChecked = false,
}: {
  id: string
  defaultChecked?: boolean
}) {
  return (
    <div className="flex items-start gap-3.5">
      <label htmlFor={id} className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm text-foreground">{SEARCH_THE_WEB.ask}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">
          {SEARCH_THE_WEB.detail}
        </span>
      </label>
      <Switch
        id={id}
        name="builtinTools"
        value="web_search"
        defaultChecked={defaultChecked}
      />
    </div>
  )
}

/** One option as a row of a List: the short label, the switch at the right. */
export function TokenOptionRow({
  option,
  id,
  defaultChecked = false,
  label,
  caption,
  trailing,
  disabled,
}: {
  option: TokenOption
  id: string
  defaultChecked?: boolean
  /** In place of the option's own label (the Advanced page's wording). */
  label?: ReactNode
  caption?: ReactNode | null
  trailing?: ReactNode
  disabled?: boolean
}) {
  const words = TOKEN_OPTIONS[option]

  return (
    <SwitchRow
      id={id}
      name={option}
      label={label ?? words.label}
      description={
        caption !== undefined ? (
          caption
        ) : option === "shareFiles" ? (
          <ShareFilesWords part="caption" text={words.caption} />
        ) : (
          words.caption
        )
      }
      defaultChecked={defaultChecked}
      trailing={trailing}
      disabled={disabled}
    />
  )
}

/**
 * One option as a field on its own, with the whole explanation under it:
 * for the page where an app signing in asks for a token.
 */
export function TokenOptionField({
  option,
  id,
  defaultChecked = false,
}: {
  option: TokenOption
  id: string
  defaultChecked?: boolean
}) {
  const words = TOKEN_OPTIONS[option]

  return (
    <div className="flex items-start gap-3.5">
      <label htmlFor={id} className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm text-foreground">{words.ask}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">
          {option === "shareFiles" ? (
            <ShareFilesWords part="detail" text={words.detail} />
          ) : (
            words.detail
          )}
        </span>
      </label>
      <Switch id={id} name={option} defaultChecked={defaultChecked} />
    </div>
  )
}
