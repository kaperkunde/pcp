import { z } from "zod"

import type { ToolAnnotations } from "../../tools/define"
import {
  atLeastOne,
  defineInnerTool,
  type ArgumentRule,
  type InnerTool,
} from "../../tools/family"
import { currentToolName, SESSION_LOG_TOOL } from "./names"

/**
 * The tools of the owner's phone: its time, its place, its calendars, its
 * reminders, its photos and its app's session log. PCP owns every name, description and
 * schema; the phone only says which groups it offers (voice/device/server.ts)
 * and runs what it is sent, so nothing a phone says ever becomes a tool's text.
 * Each is on PCP's one tool interface (tools/family.ts), its arguments
 * checked before the phone hears of the call.
 *
 * A fixed set on purpose: none adds or mails attendees. A tool added, or an
 * argument, raises DEVICE_CATALOGUE; the app is built against the same list.
 * The number is the one the app gives the newest addition PCP has, whatever
 * order PCP took them in: 2 is the photos, 3 a reminder's place.
 * The app goes by the tools it is answered.
 * A new name raises nothing: names.ts has the one an older app knows.
 */

export const DEVICE_CATALOGUE = 4

/**
 * The catalogue a reminder's place came with. An app from before it may leave
 * the place out without a word, so it is never sent one (dispatch.ts).
 */
export const PLACE_CATALOGUE = 3

/**
 * The catalogue the session log came with. The log is the app's own, of its
 * voice sessions with an assistant and never the phone's call history, so no
 * permission of iOS stands before it, and it starts at allowed for all tokens
 * (voice/device/server.ts).
 */
export const SESSION_LOG_CATALOGUE = 4

export const DEVICE_GROUPS = [
  "time",
  "location",
  "calendar",
  "reminders",
  "photos",
  "logs",
] as const

export type DeviceGroup = (typeof DEVICE_GROUPS)[number]

/** What the phone says of a group; only "granted" ones have tools. */
export const CAPABILITY_STATES = [
  "granted",
  "denied",
  "not_determined",
  "off",
  "unavailable",
] as const

export type CapabilityState = (typeof CAPABILITY_STATES)[number]
export type Capabilities = Record<DeviceGroup, CapabilityState>

export type DeviceToolSpec = Omit<InnerTool, "output"> & {
  group: DeviceGroup
  tier: "read" | "write" | "destructive"
  output: z.ZodType
  /**
   * The phone's answer also has the picture itself, base64 in `jpeg`: the
   * assistant gets it as an image, never as text, so `output` has none.
   */
  picture: boolean
  /** The phone asks the owner each time, whatever level the tool has. */
  asksOnPhone: boolean
}

const DAY_MS = 24 * 60 * 60_000
const MAX_RANGE_DAYS = 366

const WHEN =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2}))?$/

/** A day or a time that exists: 30 February does not. */
function exists(value: string): boolean {
  const day = value.slice(0, 10)
  const at = Date.parse(`${day}T00:00:00Z`)

  return (
    !Number.isNaN(at) &&
    new Date(at).toISOString().startsWith(day) &&
    !Number.isNaN(Date.parse(value))
  )
}

const when = z
  .string()
  .max(40)
  .regex(WHEN, {
    message:
      "A time with its offset (2026-10-12T09:00:00+02:00) or, for a whole day, a date (2026-10-12).",
  })
  .refine((value) => !WHEN.test(value) || exists(value), {
    message: "A date and time that exist.",
  })

const id = z.string().min(1).max(200)
const eventId = id.describe("The event's id, from list_events.")
const reminderId = id.describe("The reminder's id, from list_reminders.")
const calendarId = id.describe("A calendar's id, from list_calendars.")
const listId = id.describe("A reminder list's id, from list_reminder_lists.")
const title = z.string().min(1).max(200).describe("Its title.")
const notes = z.string().max(2_000).describe("Its notes, as text.")
const location = z.string().max(200).describe("Where it is, as text.")
const allDay = z
  .boolean()
  .describe("Whether it takes whole days: start and end are then dates.")
const alerts = z
  .array(z.number().int().min(0).max(40_320))
  .max(3)
  .describe("Alerts, as minutes before the start: [15], or [] for none.")
const span = z
  .enum(["this", "future"])
  .describe(
    "For a repeating event: this one alone (the default), or it and every later one.",
  )
const priority = z
  .enum(["none", "low", "medium", "high"])
  .describe("How important it is.")
const placeName = z
  .string()
  .min(1)
  .max(100)
  .describe(
    "What the owner calls the place: home, work, the supermarket. Alone, it is a place the phone knows already.",
  )

const PLACE_FIELDS = {
  address: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Where it is: an address, or a shop or building with its town. Needs name; never with here.",
    ),
  here: z
    .boolean()
    .optional()
    .describe(
      "true: the place is where the phone is now. Needs name; never with address.",
    ),
  radius_m: z
    .number()
    .int()
    .min(100)
    .max(50_000)
    .optional()
    .describe("How far around it counts as there, in metres (default 150)."),
  on: z
    .enum(["arrive", "leave"])
    .optional()
    .describe("Alert on arriving there (the default) or on leaving."),
}

const ONE_WHERE = {
  message: "Give address or here, not both.",
  path: ["here"],
}

/** How an assistant goes about a place: said by both tools that take one. */
const PLACE_HOW =
  "The phone remembers a place's name once it was given with address or here; from then on the name alone is enough. A name it does not know is answered not_found: ask the owner for the address, or whether they are there now. After giving an address, check with the owner that the address in the answer is the right one."

const newPlace = z
  .strictObject({ name: placeName, ...PLACE_FIELDS })
  .refine(
    ({ address, here }) => address === undefined || here === undefined,
    ONE_WHERE,
  )
  .describe("Alerts the owner on arriving at or leaving this place.")

const changedPlace = z
  .strictObject({ name: placeName.optional(), ...PLACE_FIELDS })
  .refine(
    ({ address, here }) => address === undefined || here === undefined,
    ONE_WHERE,
  )
  .refine(
    ({ name, address, here }) =>
      name !== undefined || (address === undefined && here === undefined),
    { message: "address and here need a name.", path: ["name"] },
  )
  .refine((value) => Object.values(value).some((each) => each !== undefined), {
    message: "Say what to change of the place, or null to remove it.",
  })

const limit = z
  .number()
  .int()
  .min(1)
  .max(200)
  .describe("How many at most (default 50).")

// What the phone answers. Fields it adds later are dropped, never refused.
const said = z.string()
const orNull = said.nullable()

const EVENT = z.object({
  id,
  calendar_id: id,
  title: said,
  start: when,
  end: when,
  all_day: z.boolean(),
  location: orNull,
  notes: orNull,
  recurring: z.boolean(),
  attendees: z.array(
    z.object({
      name: orNull,
      status: z.enum([
        "accepted",
        "declined",
        "tentative",
        "pending",
        "unknown",
      ]),
    }),
  ),
})

const REMINDER = z.object({
  id,
  list_id: id,
  title: said,
  due: when.nullable(),
  completed: z.boolean(),
  completed_at: when.nullable(),
  notes: orNull,
  priority: z.enum(["none", "low", "medium", "high"]),
  // Left out by an app from before reminders had one.
  place: z
    .object({
      name: said,
      address: orNull,
      radius_m: z.number().min(0),
      on: z.enum(["arrive", "leave"]),
    })
    .nullable()
    .optional(),
})

const latitude = z.number().min(-90).max(90)
const longitude = z.number().min(-180).max(180)

const PHOTO = z.object({
  id,
  taken: when.nullable(),
  latitude: latitude.nullable(),
  longitude: longitude.nullable(),
  width: z.number().int().min(0),
  height: z.number().int().min(0),
  favorite: z.boolean(),
  screenshot: z.boolean(),
  labels: z.array(said),
  has_text: z.boolean(),
})

const LOG_LINE = z.object({
  at: when,
  // Text, not a closed list: one line of a new kind must not cost the page.
  kind: said,
  text: said,
  asked: said.optional(),
  returned: said.optional(),
})

const DELETED = z.object({ deleted: z.literal(true) })

type Tier = DeviceToolSpec["tier"]

/**
 * All four hints from the tier. `idempotent`: a second time changes nothing
 * more. `shared`: a change to an event others are invited to can reach them
 * through the calendar's own service.
 */
function hints(
  tier: Tier,
  { idempotent = tier !== "write", shared = false } = {},
): ToolAnnotations {
  return {
    readOnlyHint: tier === "read",
    destructiveHint: tier === "destructive",
    idempotentHint: idempotent,
    openWorldHint: shared,
  }
}

function tool(spec: {
  group: DeviceGroup
  tier: Tier
  name: string
  title: string
  description: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  input: z.ZodObject<any>
  output: z.ZodType
  rules?: ArgumentRule[]
  annotations?: ToolAnnotations
  picture?: boolean
  asksOnPhone?: boolean
}): DeviceToolSpec {
  const {
    group,
    tier,
    output,
    picture = false,
    asksOnPhone = false,
    ...rest
  } = spec

  return {
    ...defineInnerTool({ annotations: hints(tier), ...rest, output }),
    group,
    tier,
    output,
    picture,
    asksOnPhone,
  }
}

const noArguments = () => z.strictObject({})

/** `end` is not before `start`, both days or both times. */
const orderly = (
  first: string,
  last: string,
  value: Record<string, unknown>,
): boolean => {
  const [a, b] = [value[first], value[last]]

  return (
    typeof a !== "string" ||
    typeof b !== "string" ||
    Date.parse(a) <= Date.parse(b)
  )
}

/** A whole-day event names days; any other, times. */
const datesFit = (value: Record<string, unknown>): boolean =>
  ["start", "end"].every(
    (key) =>
      typeof value[key] !== "string" ||
      value.all_day === undefined ||
      (value[key] as string).includes("T") !== value.all_day,
  )

const ORDER = { message: "end is before start.", path: ["end"] }
const DATES = {
  message:
    "With all_day true, start and end are dates (2026-10-12); otherwise times with their offset.",
  path: ["start"],
}

const TOOLS: readonly DeviceToolSpec[] = [
  tool({
    group: "time",
    tier: "read",
    name: "get_time",
    title: "Get the time",
    description:
      "Gets the time and time zone on the owner's iPhone: where they are now, which can differ from their home time zone. Answers with the time and its offset, the zone's name, the phone's language and region, and whether it shows 24 hours.",
    input: noArguments(),
    output: z.object({
      now: when,
      time_zone: said,
      utc_offset_minutes: z.number().int(),
      locale: said,
      uses_24_hour: z.boolean(),
    }),
  }),
  tool({
    group: "location",
    tier: "read",
    name: "get_location",
    title: "Get the owner's location",
    description:
      "Gets the location of the owner's iPhone: coordinates, how accurate they are, when they were measured, and the place's name, town and country when the phone knows them. For what is near the owner now, or the weather where they are.",
    input: z.strictObject({
      accuracy: z
        .enum(["approximate", "precise"])
        .optional()
        .describe(
          "approximate (the default, a few kilometres) or precise (metres; slower).",
        ),
    }),
    output: z.object({
      latitude,
      longitude,
      accuracy_m: z.number().min(0),
      at: when,
      place: z
        .object({
          name: orNull,
          locality: orNull,
          region: orNull,
          country: orNull,
        })
        .nullable(),
    }),
  }),
  tool({
    group: "calendar",
    tier: "read",
    name: "list_calendars",
    title: "List the phone's calendars",
    description:
      "Lists the calendars on the owner's iPhone: each one's id, title and account, whether events can be added to it, and which one new events go to.",
    input: noArguments(),
    output: z.object({
      calendars: z.array(
        z.object({
          id,
          title: said,
          account: said,
          writable: z.boolean(),
          default: z.boolean(),
        }),
      ),
    }),
  }),
  tool({
    group: "calendar",
    tier: "read",
    name: "list_events",
    title: "List calendar events",
    description: `Lists calendar events on the owner's iPhone between two times, from every calendar it has, soonest first: what is on today, tomorrow or next week. Each occurrence of a repeating event is listed on its own. At most ${MAX_RANGE_DAYS} days at once.`,
    input: z
      .strictObject({
        from: when.describe(
          "Where to start: a time with its offset, or a date for its start.",
        ),
        to: when.describe(
          `Where to stop, at most ${MAX_RANGE_DAYS} days after from.`,
        ),
        calendar_ids: z
          .array(calendarId)
          .max(20)
          .optional()
          .describe("Only these calendars. Default: all of them."),
        query: z
          .string()
          .max(100)
          .optional()
          .describe("Only events whose title, place or notes contain this."),
        limit: limit.optional(),
      })
      .refine((value) => orderly("from", "to", value), {
        message: "to is before from.",
        path: ["to"],
      })
      .refine(
        ({ from, to }) =>
          !(Date.parse(to) - Date.parse(from) > MAX_RANGE_DAYS * DAY_MS),
        {
          message: `At most ${MAX_RANGE_DAYS} days after from.`,
          path: ["to"],
        },
      ),
    output: z.object({ events: z.array(EVENT), truncated: z.boolean() }),
  }),
  tool({
    group: "calendar",
    tier: "write",
    name: "create_event",
    title: "Add a calendar event",
    description:
      "Creates a calendar event on the owner's iPhone, in the calendar named or the one new events go to. It invites nobody. Answers with the event as it was saved.",
    input: z
      .strictObject({
        title,
        start: when.describe("When it starts: a time with its offset."),
        end: when.describe("When it ends."),
        all_day: allDay.optional(),
        calendar_id: calendarId.optional(),
        location: location.optional(),
        notes: notes.optional(),
        alerts_minutes_before: alerts.optional(),
      })
      .refine((value) => orderly("start", "end", value), ORDER)
      .refine(
        (value) => datesFit({ ...value, all_day: value.all_day ?? false }),
        DATES,
      ),
    output: z.object({ event: EVENT }),
  }),
  tool({
    group: "calendar",
    tier: "write",
    name: "update_event",
    title: "Change a calendar event",
    description:
      "Updates a calendar event on the owner's iPhone: moves it, renames it, or changes its place, notes, alerts or calendar. Only what is given changes. Others invited to it may hear of the change from their calendar.",
    input: z
      .strictObject({
        event_id: eventId,
        span: span.optional(),
        title: title.optional(),
        start: when.optional().describe("Its new start."),
        end: when.optional().describe("Its new end."),
        all_day: allDay.optional(),
        calendar_id: calendarId.optional(),
        location: location.optional(),
        notes: notes.optional(),
        alerts_minutes_before: alerts.optional(),
      })
      .refine((value) => orderly("start", "end", value), ORDER)
      .refine(datesFit, DATES),
    output: z.object({ event: EVENT }),
    rules: [
      atLeastOne(
        [
          "title",
          "start",
          "end",
          "all_day",
          "calendar_id",
          "location",
          "notes",
          "alerts_minutes_before",
        ],
        "Say what to change: at least one field beside event_id and span.",
      ),
    ],
    annotations: hints("write", { idempotent: true, shared: true }),
  }),
  tool({
    group: "calendar",
    tier: "destructive",
    name: "delete_event",
    title: "Delete a calendar event",
    description:
      "Deletes a calendar event on the owner's iPhone, for good. Others invited to it may hear of it from their calendar.",
    input: z.strictObject({ event_id: eventId, span: span.optional() }),
    output: DELETED,
    annotations: hints("destructive", { shared: true }),
  }),
  tool({
    group: "reminders",
    tier: "read",
    name: "list_reminder_lists",
    title: "List the reminder lists",
    description:
      "Lists the reminder lists on the owner's iPhone: each one's id, title and account, and which one new reminders go to.",
    input: noArguments(),
    output: z.object({
      lists: z.array(
        z.object({ id, title: said, account: said, default: z.boolean() }),
      ),
    }),
  }),
  tool({
    group: "reminders",
    tier: "read",
    name: "list_reminders",
    title: "List reminders",
    description:
      "Lists reminders on the owner's iPhone: open ones unless asked for others, from every list or the ones named, with when each is due, its place, its notes and its priority.",
    input: z.strictObject({
      list_ids: z
        .array(listId)
        .max(20)
        .optional()
        .describe("Only these lists. Default: all of them."),
      status: z
        .enum(["open", "completed", "all"])
        .optional()
        .describe("Which ones: open (the default), completed or all."),
      due_before: when
        .optional()
        .describe("Only those due before this time or date."),
      limit: limit.optional(),
    }),
    output: z.object({ reminders: z.array(REMINDER), truncated: z.boolean() }),
  }),
  tool({
    group: "reminders",
    tier: "write",
    name: "create_reminder",
    title: "Add a reminder",
    description: `Creates a reminder on the owner's iPhone, in the list named or the one new reminders go to. With a time in due, the phone alerts them then; with a place, when they arrive there or leave. ${PLACE_HOW}`,
    input: z.strictObject({
      title,
      list_id: listId.optional(),
      due: when.optional().describe("When it is due: a time, or a date."),
      notes: notes.optional(),
      priority: priority.optional(),
      place: newPlace.optional(),
    }),
    output: z.object({ reminder: REMINDER }),
  }),
  tool({
    group: "reminders",
    tier: "write",
    name: "update_reminder",
    title: "Change a reminder",
    description: `Updates a reminder on the owner's iPhone: its title, when it is due, the place it goes off at, notes, priority or list. Only what is given changes. ${PLACE_HOW}`,
    input: z.strictObject({
      reminder_id: reminderId,
      title: title.optional(),
      due: when
        .nullable()
        .optional()
        .describe("When it is due now; null takes the due time away."),
      notes: notes.optional(),
      priority: priority.optional(),
      list_id: listId.optional(),
      place: changedPlace
        .nullable()
        .optional()
        .describe(
          "The place it goes off at, on arriving or leaving. Fields left out stay as they are; null removes the place.",
        ),
    }),
    output: z.object({ reminder: REMINDER }),
    rules: [
      atLeastOne(
        ["title", "due", "notes", "priority", "list_id", "place"],
        "Say what to change: at least one field beside reminder_id.",
      ),
    ],
    annotations: hints("write", { idempotent: true }),
  }),
  tool({
    group: "reminders",
    tier: "write",
    name: "complete_reminder",
    title: "Tick off a reminder",
    description:
      "Completes a reminder on the owner's iPhone (ticks it off), or opens it again with completed false.",
    input: z.strictObject({
      reminder_id: reminderId,
      completed: z
        .boolean()
        .optional()
        .describe("true (the default): done. false: open again."),
    }),
    output: z.object({ reminder: REMINDER }),
    annotations: hints("write", { idempotent: true }),
  }),
  tool({
    group: "reminders",
    tier: "destructive",
    name: "delete_reminder",
    title: "Delete a reminder",
    description:
      "Deletes a reminder on the owner's iPhone, for good. To tick one off, use complete_reminder.",
    input: z.strictObject({ reminder_id: reminderId }),
    output: DELETED,
  }),
  tool({
    group: "photos",
    tier: "read",
    name: "search_photos",
    title: "Search the owner's photos",
    description:
      "Searches the photos on the owner's iPhone by what is in them, the text on them, date, place or album. Answers with facts about each photo and never the picture: its id, when and where it was taken, its size, what the phone saw in it (labels) and whether it has text; get_photo gets one. query is one or two nouns, which must all match: in English for what is in the photo, in its own language for text on it. When not_looked_at is above 0, the phone has not looked into that many photos yet: search again, or narrow it by date. limited_access true means that the app may see only the photos the owner chose.",
    input: z
      .strictObject({
        query: z
          .string()
          .max(100)
          .optional()
          .describe(
            'One or two nouns that must all match, such as "dog beach" (English), or a word written on the photo, in its own language.',
          ),
        from: when
          .optional()
          .describe("Only photos taken from this time or date on."),
        to: when
          .optional()
          .describe("Only photos taken up to this time or date."),
        latitude: latitude
          .optional()
          .describe("Only photos taken near this place; with longitude."),
        longitude: longitude
          .optional()
          .describe("The place's longitude; with latitude."),
        radius_km: z
          .number()
          .min(1)
          .max(1_000)
          .optional()
          .describe(
            "How far from that place, in kilometres (default 10). Only with latitude and longitude.",
          ),
        album: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Only photos in the album of this name."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("How many at most (default 20)."),
      })
      .refine((value) => orderly("from", "to", value), {
        message: "to is before from.",
        path: ["to"],
      })
      .refine(
        (value) =>
          (value.latitude === undefined) === (value.longitude === undefined),
        {
          message: "latitude and longitude go together.",
          path: ["latitude"],
        },
      )
      .refine(
        (value) =>
          value.radius_km === undefined ||
          value.latitude !== undefined ||
          value.longitude !== undefined,
        {
          message: "radius_km needs a place: latitude and longitude.",
          path: ["radius_km"],
        },
      ),
    output: z.object({
      photos: z.array(PHOTO),
      truncated: z.boolean(),
      not_looked_at: z.number().int().min(0),
      limited_access: z.boolean(),
    }),
  }),
  tool({
    group: "photos",
    tier: "read",
    name: "get_photo",
    title: "Get one of the owner's photos",
    description:
      "Gets one photo from the owner's iPhone, as an image with the facts search_photos gives of it; a large one comes as a kept file, which view_image shows. The phone shows the owner the photo and asks them each time whether you may have it, so tell them which one you ask for and why. When it says that they have not answered yet, call it again with the same photo_id.",
    input: z.strictObject({
      photo_id: id.describe("The photo's id, from search_photos."),
    }),
    output: z.object({ photo: PHOTO }),
    picture: true,
    asksOnPhone: true,
  }),
  tool({
    group: "logs",
    tier: "read",
    name: SESSION_LOG_TOOL,
    title: "Get the voice session's log",
    description:
      "Gets the session log of the PCP app on the owner's iPhone: what was said in voice sessions with an assistant, not the phone's call history. The app keeps it of its own voice sessions only, never of calls with other people. Oldest line first: why it was silent, answered itself or cut in, and what its on-device model chose. Of the voice session that is on, or an earlier one of the same conversation. Each line has its time, a kind (call: the voice session itself; pcp: to and from PCP; turn: what the session did, and its waits; model: a question to the on-device model, with what it was asked and what it returned; voice: the spoken voice) and its text, which holds what was said. calls says how many voice sessions have a log; next, when not null, is the after to go on with.",
    input: z.strictObject({
      calls_ago: z
        .number()
        .int()
        .min(0)
        .max(4)
        .optional()
        .describe(
          "Which voice session: 0 (the default) for the one that is on, 1 for the one before it in this conversation, and so on.",
        ),
      after: z
        .number()
        .int()
        .min(0)
        .max(10_000_000)
        .optional()
        .describe(
          "Where to go on: the next of the answer before. Default: 0, from the start.",
        ),
    }),
    output: z.object({
      calls: z.number().int().min(0),
      lines: z.array(LOG_LINE),
      next: z.number().int().min(0).nullable(),
    }),
  }),
]

/** Every tool, in the catalogue's order. */
export function deviceTools(): readonly DeviceToolSpec[] {
  return TOOLS
}

/** A tool by its name, or by the one it had until this release. */
export function deviceTool(name: string): DeviceToolSpec | undefined {
  const now = currentToolName("device", name)

  return TOOLS.find((each) => each.name === now)
}

/** The tools of the groups the phone says are granted. */
export function grantedTools(
  capabilities: Partial<Record<string, string>>,
): DeviceToolSpec[] {
  return TOOLS.filter((each) => capabilities[each.group] === "granted")
}
