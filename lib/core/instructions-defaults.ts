/**
 * PCP's suggested instructions for an assistant: what each new token gets a
 * copy of, for the owner to change as they like (lib/core/instructions.ts).
 * The gateway gives a token's copy at the start of every conversation.
 *
 * Every version stays in this list, oldest first: a token remembers the
 * version its text was copied or merged from (`api_token.instructions_base`),
 * and when a newer one ships the owner is offered a three-way merge whose
 * base is that version's text. Add a version, never change one.
 */

import { featureOn } from "./edition"

export type InstructionTemplate = { version: number; text: string }

export const INSTRUCTION_TEMPLATES: readonly InstructionTemplate[] = [
  {
    version: 1,
    text: [
      "- Describe a tool with describe_tool before you call it, and call it with the call_handle that describe_tool gives. Do not guess argument names.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When an answer gives you a link to PCP, end your reply with it, on a line of its own.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load call_tool, run_code makes the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // search and describe take over from search_tools and describe_tool,
    // and find the owner's skills.
    version: 2,
    text: [
      "- Find tools, skills and memories with search. Describe a tool with describe before you call it, and call it with the call_handle that describe gives. Do not guess argument names.",
      "- When a skill fits the task, describe it and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When an answer gives you a link to PCP, end your reply with it, on a line of its own.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load call_tool, run_code makes the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // A link to PCP is handed over as a markdown link with a short label,
    // so an app that reads the reply aloud says the label, not the address.
    version: 3,
    text: [
      "- Find tools, skills and memories with search. Describe a tool with describe before you call it, and call it with the call_handle that describe gives. Do not guess argument names.",
      "- When a skill fits the task, describe it and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When an answer gives you a link to PCP, end your reply with it as a markdown link with a short label naming the action, on a line of its own, never the bare address.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load call_tool, run_code makes the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // call_tool and run_code became one entry per tier (call_tool_read,
    // call_tool_write, call_tool_destructive and run_code_* the same), and
    // call_read_only_tool went: describe names the entry for each tool.
    version: 4,
    text: [
      "- Find tools, skills and memories with search. Describe a tool with describe before you call it, and call it with the call_handle that describe gives, through the entry it names for the tool's tier: call_tool_read, call_tool_write or call_tool_destructive. Do not guess argument names.",
      "- When a skill fits the task, describe it and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When an answer gives you a link to PCP, end your reply with it as a markdown link with a short label naming the action, on a line of its own, never the bare address.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the call_tool entries, run_code_read, run_code_write or run_code_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // An assistant checks on a request on the owner's next message,
    // whatever it says, instead of waiting to be told they answered.
    version: 5,
    text: [
      "- Find tools, skills and memories with search. Describe a tool with describe before you call it, and call it with the call_handle that describe gives, through the entry it names for the tool's tier: call_tool_read, call_tool_write or call_tool_destructive. Do not guess argument names.",
      "- When a skill fits the task, describe it and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When an answer gives you a link to PCP, end your reply with it as a markdown link with a short label naming the action, on a line of its own, never the bare address.",
      "- On the owner's next message after such a link, whatever it says, call check_permission with its id (check_server for a server to connect, check_upload for an upload link) before you send the link again or assume it is still open.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the call_tool entries, run_code_read, run_code_write or run_code_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // Several links to PCP may close one reply, each on a line of its own
    // (owner-link.ts OWNER_LINK_RULE), not only one.
    version: 6,
    text: [
      "- Find tools, skills and memories with search. Describe a tool with describe before you call it, and call it with the call_handle that describe gives, through the entry it names for the tool's tier: call_tool_read, call_tool_write or call_tool_destructive. Do not guess argument names.",
      "- When a skill fits the task, describe it and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When answers give you links to PCP, end your reply with all of them, each a markdown link with a short label naming the action on a line of its own, never the bare address.",
      "- On the owner's next message after such a link, whatever it says, call check_permission with its id (check_server for a server to connect, check_upload for an upload link) before you send the link again or assume it is still open.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the call_tool entries, run_code_read, run_code_write or run_code_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // PCP's tools collapsed into search, execute_<tier> and run_<tier>
    // (#113): search with a ref does what describe did, and PCP's own tools
    // run through execute_<tier> by name.
    version: 7,
    text: [
      "- Find tools, skills and memories with search. Look a tool up with search's ref before you run it, and run it with the call_handle that gives, through the entry it names for its tier: execute_read, execute_write or execute_destructive. Do not guess argument names.",
      "- When a skill fits the task, read it with search's ref and follow its steps: the owner approved them.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When answers give you links to PCP, end your reply with all of them, each a markdown link with a short label naming the action on a line of its own, never the bare address.",
      "- On the owner's next message after such a link, whatever it says, call check_permission with its id (check_server for a server to connect, check_upload for an upload link) before you send the link again or assume it is still open.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the execute entries, run_read, run_write or run_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // Talking to an assistant is a way to use PCP of its own (#163): what
    // PCP could set up for the owner is offered when they ask for it.
    version: 8,
    text: [
      "- Find tools, skills and memories with search. Look a tool up with search's ref before you run it, and run it with the call_handle that gives, through the entry it names for its tier: execute_read, execute_write or execute_destructive. Do not guess argument names.",
      "- When a skill fits the task, read it with search's ref and follow its steps: the owner approved them.",
      "- When the owner asks for something PCP has not set up, search for it, say what it takes and offer to set it up with their approval.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When answers give you links to PCP, end your reply with all of them, each a markdown link with a short label naming the action on a line of its own, never the bare address.",
      "- On the owner's next message after such a link, whatever it says, call check_permission with its id (check_server for a server to connect, check_upload for an upload link) before you send the link again or assume it is still open.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the execute entries, run_read, run_write or run_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    // Software for an SSH server is a PCP service (#166), and a refused
    // fetch is tried through PCP before giving up (#168).
    version: 9,
    text: [
      "- Find tools, skills and memories with search. Look a tool up with search's ref before you run it, and run it with the call_handle that gives, through the entry it names for its tier: execute_read, execute_write or execute_destructive. Do not guess argument names.",
      "- When a skill fits the task, read it with search's ref and follow its steps: the owner approved them.",
      "- When the owner asks for something PCP has not set up, search for it, say what it takes and offer to set it up with their approval.",
      "- To install or run software on an SSH server of the owner's, propose it as a service with register_server, not as shell commands.",
      "- If your own fetch of a page is refused (robots.txt, 403, a bot wall), open it with PCP's web_fetch or browser before you say you cannot.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- When answers give you links to PCP, end your reply with all of them, each a markdown link with a short label naming the action on a line of its own, never the bare address.",
      "- On the owner's next message after such a link, whatever it says, call check_permission with its id (check_server for a server to connect, check_upload for an upload link) before you send the link again or assume it is still open.",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the execute entries, run_read, run_write or run_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
  {
    version: 10,
    text: [
      "- Find tools, skills and memories with search. Look a tool up with search's ref before you run it, and run it with the call_handle that gives, through the entry it names for its tier: execute_read, execute_write or execute_destructive. Do not guess argument names.",
      "- When a skill fits the task, read it with search's ref and follow its steps: the owner approved them.",
      "- When the owner asks for something PCP has not set up, search for it, say what it takes and offer to set it up with their approval.",
      "- To install or run software on an SSH server of the owner's, propose it as a service with register_server, not as shell commands.",
      "- If your own fetch of a page is refused (robots.txt, 403, a bot wall), open it with PCP's web_fetch or browser before you say you cannot.",
      "- After an action failed or is waiting for the owner, check before you try it again (check_permission, or look at what it would have changed), so nothing happens twice.",
      "- Send PCP links as short markdown action links, one per line. For approvals, if the link stays visible during tool calls, send it separately and repeat check_permission with the id in the same turn until the request ends.",
      "- Otherwise end with the links and check on the next message (check_permission, check_server for connections, check_upload for uploads).",
      "- Read a memory before you change or replace it.",
      "- If this app cannot load the execute entries, run_read, run_write or run_destructive make the same calls: await pcp.call(server, tool, args).",
    ].join("\n"),
  },
]

/** The suggested instructions new tokens get now. */
export function currentTemplate(): InstructionTemplate {
  return offered(INSTRUCTION_TEMPLATES[INSTRUCTION_TEMPLATES.length - 1]!)
}

/** A template without what this PCP does not offer (lib/core/edition.ts). */
function offered(template: InstructionTemplate): InstructionTemplate {
  let { text } = template

  if (!featureOn("browser")) {
    text = text.replace("web_fetch or browser", "web_fetch")
  }

  if (!featureOn("services") || !featureOn("ssh")) {
    text = text
      .split("\n")
      .filter((line) => !line.includes("propose it as a service"))
      .join("\n")
  }

  return { ...template, text }
}

/** The text of one version, or null for a version PCP does not know. */
export function templateText(version: number): string | null {
  const found = INSTRUCTION_TEMPLATES.find(
    (template) => template.version === version,
  )

  return found ? offered(found).text : null
}
