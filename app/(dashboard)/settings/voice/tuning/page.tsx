import type { Metadata } from "next"

import { Disclosure } from "@kaperkunde/ui/disclosure"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@kaperkunde/ui/table"
import { LocalDate } from "@/components/local-date"
import {
  DeleteMeasured,
  MeasureCalls,
  type ShownValue,
  TuningValues,
} from "@/components/voice-tuning"
import {
  measured,
  type Spread,
  TURN_SIGNALS,
  type TurnCounts,
} from "@/lib/core/voice/measure"
import { readTuning, type TuningValue } from "@/lib/core/voice/tuning"
import { shownUnit, toShown } from "@/lib/core/voice/tuning-values"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Voice tuning" }

export const dynamic = "force-dynamic"

const SHOWN_DAYS = 30
const SHOWN_CHANGES = 50

const SIGNALS: Record<(typeof TURN_SIGNALS)[number], string> = {
  repeated: "You said it again",
  asked_if_there: "You asked if anyone was there",
  corrected: "You corrected what was just said",
  phone_line_misfit: "A line of your phone did not fit",
}
const LAYERS: Record<TurnCounts["lines"][number]["layer"], string> = {
  phone: "Decided by your phone",
  model: "Decided by the fast model",
  none: "Nobody was certain, or you cut it off",
}

const time = (spread: Spread) =>
  spread
    ? `${(spread.middle / 1_000).toFixed(1)} / ${(spread.slow / 1_000).toFixed(1)} s`
    : "–"
const share = (value: number | null) =>
  value === null ? "–" : `${Math.round(value * 100)}%`

const asShown = (one: TuningValue): ShownValue => ({
  name: one.name,
  label: one.label,
  help: one.help,
  unit: shownUnit(one),
  value: toShown(one, one.value),
  default: toShown(one, one.default),
  min: toShown(one, one.min),
  max: toShown(one, one.max),
})

function Numbers({ label, counts }: { label: string; counts: TurnCounts }) {
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap">{label}</TableCell>
      <TableCell>{counts.turns}</TableCell>
      <TableCell className="whitespace-nowrap">
        {time(counts.wait_ms)}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {time(counts.answer_ms)}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {time(counts.sound_ms)}
      </TableCell>
      <TableCell>{share(counts.cut_off)}</TableCell>
    </TableRow>
  )
}

/**
 * Settings → Voice → Tuning: every value a voice call goes by, with what it
 * was, and how calls went, for an owner who lets them be measured.
 */
export default async function VoiceTuningPage() {
  const ctx = await requireContext()
  const [{ measure, values, changes }, { all, days }] = await Promise.all([
    readTuning(ctx),
    measured(ctx),
  ])
  const own = values.filter(({ of }) => of === "pcp")
  const phones = values.filter(({ of }) => of === "phone")
  const named = new Map(values.map((one) => [one.name, one]))
  const was = (name: string, value: number | null) => {
    const def = named.get(name)
    if (value === null) return "the default"
    return def ? `${toShown(def, value)} ${shownUnit(def)}`.trim() : `${value}`
  }
  const wrong = TURN_SIGNALS.filter((signal) => all.signals[signal])

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/settings/voice", label: "Voice" }}
        title="Tuning"
        description="What your voice calls go by, and how they went. Without a change from you, a better default reaches you with a new version of PCP or the app."
      />

      <MeasureCalls on={measure} />

      {all.turns > 0 ? (
        <ListSection
          title="How your calls went"
          description="Each time is the middle one, then the one a tenth is slower than. An answer's times count from when your words were sent. Days are in UTC."
        >
          <List>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Day</TableHead>
                  <TableHead>Turns</TableHead>
                  <TableHead>Sent after you stopped</TableHead>
                  <TableHead>Answer there</TableHead>
                  <TableHead>Answer begun</TableHead>
                  <TableHead>Sent too early</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <Numbers label="All" counts={all} />
                {days.slice(0, SHOWN_DAYS).map(({ day, ...counts }) => (
                  <Numbers key={day} label={day} counts={counts} />
                ))}
              </TableBody>
            </Table>
          </List>
        </ListSection>
      ) : measure ? (
        <p className="px-1 text-[13px] text-muted-foreground">
          Nothing was measured yet: the numbers show here after your next call.
        </p>
      ) : null}

      {all.lines.length > 0 ? (
        <ListSection title="Answers that waited while you said more">
          <List as="ul">
            {all.lines.map((line) => (
              <ListRow
                as="li"
                key={line.layer}
                title={LAYERS[line.layer]}
                description={[
                  line.kept && `${line.kept} said`,
                  line.dropped && `${line.dropped} not said`,
                  line.passed_on && `${line.passed_on} not certain enough`,
                  line.cut_off && `${line.cut_off} cut off`,
                  line.certainty &&
                    `mostly ${share(line.certainty.middle)} certain`,
                  line.ms && `took ${time(line.ms)}`,
                ]
                  .filter(Boolean)
                  .join(", ")}
              />
            ))}
          </List>
        </ListSection>
      ) : null}

      {wrong.length > 0 ? (
        <ListSection title="What went wrong">
          <List as="ul">
            {wrong.map((signal) => (
              <ListRow
                as="li"
                key={signal}
                title={SIGNALS[signal]}
                trailing={all.signals[signal]}
              />
            ))}
          </List>
        </ListSection>
      ) : null}

      {phones.length > 0 ? (
        <TuningValues title="Your phone" values={phones.map(asShown)} />
      ) : null}
      <TuningValues title="PCP" values={own.map(asShown)} />

      {changes.length > 0 ? (
        <Disclosure
          title="What was changed"
          description="Each value with what it was, to take a change back."
        >
          <ul className="flex flex-col gap-2 text-[13px]">
            {changes.slice(0, SHOWN_CHANGES).map((one, index) => (
              <li key={`${one.at}${one.name}${index}`}>
                {named.get(one.name)?.label ?? one.name}: from{" "}
                {was(one.name, one.from)} to {was(one.name, one.to)}, by{" "}
                {one.by === "owner" ? "you" : "an assistant"} on{" "}
                <LocalDate value={one.at} />
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}

      <DeleteMeasured turns={all.turns} />
    </PageColumn>
  )
}
