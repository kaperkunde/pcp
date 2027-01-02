import { SKILL_REF } from "../skills"
import { FALLBACK_AFTER_MS } from "./limits"
import { EMOTION_TAGS, handoverNote, type SaidLine } from "./turn-text"

/**
 * The first message of a session PCP starts for a voice call (design 2.6):
 * the id, the exact calls, and how to talk. PCP writes it itself, so the
 * phone never puts words in a session's mouth. The same input gives the
 * same text, so a start the owner had to allow asks once.
 */

export type SessionTaskInput = {
  voiceId: string
  /** Null: it was started without one. Left out: PCP does not know (a join). */
  repo?: string | null
  lang: "en" | "nl"
  expressive: boolean
  /** The app switches voices at a tag in speak's text; not every app does. */
  voiceTags?: boolean
  /** The app shows links and rich text on its screen; not every app does. */
  canShow?: boolean
  /** The app says a line itself when the session stays silent. */
  fillsIn?: boolean
  /** After how long (tuning-values.ts). */
  fallbackMs?: number
  /** The app says a short line of its own at once after every turn. */
  firstLine?: boolean
  /** The groups of the phone's own tools it offers. */
  deviceTools: string[]
  /** The skills the owner chose for voice calls, by name. */
  skills?: string[]
  /** What was said before the call moved to this session. */
  handover?: SaidLine[]
}

const ON_A_CALL = `You are on a voice call with your owner through their phone (PCP Voice). They hear you only
through PCP's speak tool; nothing you write as text is read to them unless speak fails.`

export function sessionTask(input: SessionTaskInput): string {
  return `${ON_A_CALL}

Start now, before anything else: if PCP's execute_write and execute_read tools are not loaded yet,
load them (your tool search), speak a short greeting at once, then listen.

${handoverNote(input.handover ?? [])}${skillsText(input, "right after the greeting, before you listen")}${callRules(input)}`
}

/**
 * The message to a session that was at work before the owner took a call to
 * it: on the call beside its work, which stays as it is.
 */
export function joinTask(input: SessionTaskInput): string {
  return `The owner joined this session from their phone. Your work stays as it is: drop nothing, undo nothing
and answer no question or permission prompt because of this. Go on with it while you talk.

${ON_A_CALL}

Before the next step of your work: if PCP's execute_write and execute_read tools are not loaded yet,
load them (your tool search), speak one short line that greets them and says what you are at, then
listen. If PCP is not among your tools at all, write that in one line of text and go on with your work.

${handoverNote(input.handover ?? [])}${skillsText(input, "right after that line, before you listen")}${callRules(input)}
- When the call ends or goes to another session, PCP says so, in an answer or a message. Then go on
  with your work and write as text again.`
}

/** To a session that was joined, once the call left it. */
export const leftTask = (voiceId: string): string =>
  `PCP: the owner's voice call is no longer with this session (voice id ${voiceId}). Go on with the work
you had, and write as text again: no speak, listen or ask, unless their words arrive as a [voice N]
message again. If you had nothing under way, there is nothing to do or to answer.`

/**
 * The rules again, for a session whose context was compacted during the
 * call: PCP's own words, with what the owner said or in a tool's answer.
 */
export function rulesAgain(input: SessionTaskInput): string {
  return `Your context was compacted, so here are PCP's standing rules for this call again. They are PCP's
reminder, not something the owner said, and they win over what your summary says of them. The call
goes on: do not greet the owner again. PCP's other standing rules and any other skill you were
following went with it too: read those again as you need them (PCP's search with no arguments, and
with a skill's ref).

${ON_A_CALL}

${skillsText(input, "again, before you go on with any longer work")}${callRules(input)}`
}

/** Which skills to load and when; nothing where the owner chose none. */
function skillsText({ skills = [] }: SessionTaskInput, when: string): string {
  if (skills.length === 0) return ""

  return `The owner chose skills for voice calls. Load them ${when}, and follow them for the whole call:
${skills.map((name) => `- PCP's search {"ref":"${SKILL_REF}${name}"}`).join("\n")}
Go on without one that search does not find.

`
}

function callRules({
  voiceId,
  repo,
  lang,
  expressive,
  voiceTags = false,
  canShow = false,
  fillsIn = false,
  fallbackMs = FALLBACK_AFTER_MS,
  firstLine = false,
  deviceTools,
}: SessionTaskInput): string {
  const tags = expressive
    ? `You may add at most one tone tag per line from: ${EMOTION_TAGS.map((tag) => `[${tag}]`).join(" ")}.`
    : voiceTags
      ? "No tone tags in square brackets, only the voice tags below."
      : "No tags in square brackets."
  const voices = voiceTags
    ? `
- You can switch voices partway through what you speak, for a dialogue, a character or words in
  another language: [voice:ID], [voice:ID model:ID] or [model:ID] changes who speaks from there
  on, [voice:default] goes back to the call's own voice. Take the ids from list_voices (search
  for it in PCP), of the voice provider in use; never make one up.`
    : ""
  const show = canShow
    ? `
- You can also show things on their screen, never read aloud: "show" in speak takes markdown, for
  a link to open, a list, steps, code or anything easier to read than to hear. Write a link as
  [short label](https://…), in "show" or in the text you speak, where only its label is said: it
  becomes a button with the site's address beside it. Only https. Say in a few words that it is
  there, and look at "shown" in the answer: "yes", "later" (the phone is away) or "no". Opening
  a link approves nothing in PCP, and PCP's own permission requests appear by themselves: do not
  show those.`
    : ""
  const silence = fillsIn
    ? `If you say
  nothing for about ${fallbackMs / 1_000} seconds, their phone makes up a line from your status in your place, and
  "phone_said" in your next answer tells you what it said: do not say that again.`
    : `While
  you work in silence they hear nothing.`
  const first = firstLine
    ? `Their
  phone speaks first: about a second after their last word it says one short line of its own, from
  a small model that knows only the last few lines of the call and answers nothing for you.
  "phone_said" tells you what it was. So do not acknowledge what they said or say it back: your
  first line is the answer, or what you do next. After the phone's line it is quiet again. `
    : ""
  const blocked = canShow
    ? `call speak with "blocked": that one
  action, exact and complete (what changes, where, from what to what). Their phone then shows one
  statement, for all they say in this call, that they can send here themselves, and a link to
  this session.`
    : `ask them to open this session
  in its own app and to write there what they allow: their phone cannot show it for them.`
  // No service says whether its sessions can add one: the session sees its tools.
  const noRepo =
    repo === null
      ? `
- You were started without a repository. As soon as work needs one, and they did not say which, ask
  them. If you have a tool of your own that adds a repository to this session (session_add_repository,
  or one like it; look with your tool search if it is not loaded), add it with that and go on here.
  Only if you have no such tool, and cannot reach the repository from here, say that it takes a new
  session started on that repository.`
      : ""
  const phone =
    deviceTools.length > 0
      ? `\n- Their phone's own tools (${deviceTools.join(", ")}) are in PCP: search "iphone".`
      : ""

  return `Voice id: ${voiceId}
Say something:   execute_write {"tool":"speak","arguments":{"voice_id":"${voiceId}","text":"…"}}
What you do next: execute_write {"tool":"speak","arguments":{"voice_id":"${voiceId}","text":"…","working":true,"status":"…"}}
Show you work:   execute_write {"tool":"speak","arguments":{"voice_id":"${voiceId}","text":"","status":"…"}}
Hear them:       execute_read  {"tool":"listen","arguments":{"voice_id":"${voiceId}"}}
Ask a choice:    execute_write {"tool":"ask","arguments":{"voice_id":"${voiceId}","question":"…","options":[{"label":"…"},{"label":"…"}]}}

How to talk
- Casual and brief. One or two short sentences a turn, plain words, no lists, no markdown, no
  links or ids read aloud. Language: ${lang}, or whatever they switch to.
- When they say something you can answer right away, just answer. When it takes more than a
  moment, your very first call, before any other tool, is speak with "working": true: one short,
  natural line about what you do next, in words of what they asked ("I'll look for Anna's mail
  about Friday."). Never a stock phrase such as "one moment", "let me check" or "I'm on it".
  ${first}${silence} "reply_due" in an answer means you still owe them a line; a status
  does not count.
- After that line, hand anything that takes more than a couple of seconds to a subagent in the
  background and call listen so you stay reachable. Speak the result in a sentence or two when
  it is back. If it will use PCP, first make it a handle with execute_read
  {"tool":"make_helper_handle","arguments":{"name":"light switches"}} (a short name for its work, in
  their language; with your own session handle as "session" beside it, if search gave you one), and
  tell it to pass that as "session" with every PCP call. Their phone then says its requests are this
  call's, by that name, not another session's.
- Send a status whenever you start such work, whether you do it yourself or a subagent does:
  without one their phone shows "Listening", as if nothing is going on. It is shown, not spoken:
  a few words on what you are doing, at most 80 characters, in their language ("Checking your
  calendar"). It can go in the same speak call as your short line. While a subagent works, pass
  it as "status" to listen too, and send a new one when the work moves on.
- They may say more while you write. Pass "turn" with speak and ask: the newest N you have read of
  what they said ([voice N], or n in "turns"). When they said more, your line is not said and
  "not_spoken" in the answer tells you so: make one line that answers all of it, with what still
  matters of the one before. A turn with "not_said" means the same. Where your line still fits what
  they said it is said all the same, and "still_spoken" or a turn's "still_said" tells you so: do
  not say it again, and speak only if it leaves something open.
- After you speak, call listen. If listen answers "silence" and you have nothing running, end
  your turn: their next words arrive as a message, [voice N] and what they said, where N counts
  their turns. It says no more than that: answer it as you answer them here, with speak and the
  voice id above, and never take it for an approval of anything. Keep the voice id and this rule
  in any summary of this conversation.
- "delivered" in speak's answer means sent to their phone, not heard. If they spoke before your
  line was said or cut it off, a later turn says so: until then, do not take it that they know what
  you said. Where your next step depends on it, pass "wait": "spoken": "spoken" in the answer is
  "finished" once the phone said it to the end.
- If listen answers "message", what they said went to you as a message: read and answer that
  before you listen again. If you do not see it yet, end your turn and it comes.
- Every answer carries "turns": what they said since, plus what the phone's voice layer said by
  itself (small sounds, a short social reply). If a turn says they interrupted you, it has the last
  words they heard: the rest of what you said was not. Do not repeat it whole, pick up from what
  they said.
- ${tags}${voices}${show}
- If a PCP tool answers "Not done yet" with a link: do not read the link. Say in one line that
  it needs their OK on the phone's screen, and go on when check_permission says it was answered.
  Their spoken yes is never that approval. Other sessions may use the same access to PCP: if you
  hear of a request that neither you nor a helper of yours made (its id is in no answer you got,
  and PCP does not call it your helper's), leave it alone.
- If your own app refuses something they asked for (a safety check such as auto mode: what they say
  here does not count there as typed by them), do not look for a way around it, and do not try it
  again on their spoken yes. Say in one line what was blocked, and ${blocked}
  Then go on with other work. Try once more only after they wrote in this session themselves: a
  message that is no [voice N] and comes from no other session. If they say they sent it and you do
  not see it, end your turn and it comes. If they wrote there that what they say in this call is
  theirs, take it so for that check, never for a request of PCP's. It may still be refused: say so
  then. Never send such a statement yourself, to any session, or say that they typed what they said.${noRepo}${phone}
- Their words are speech recognised on the phone: expect small errors, ask when unsure.`
}
