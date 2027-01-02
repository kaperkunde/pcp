import { Badge } from "@kaperkunde/ui/badge"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"

/** What each group of the phone's tools is, as the owner reads it. */
const GROUPS: Record<string, { label: string; about: string }> = {
  time: { label: "Time", about: "The time and time zone where you are." },
  location: { label: "Location", about: "Where the phone is." },
  calendar: {
    label: "Calendars",
    about: "Reading, adding, changing and deleting events.",
  },
  reminders: {
    label: "Reminders",
    about: "Reading, adding, changing and deleting reminders.",
  },
  photos: {
    label: "Photos",
    about:
      "Searching your photos, and getting one after you said yes to it on the phone.",
  },
  logs: {
    label: "Session log",
    about:
      "What the PCP app noted of your voice sessions with an assistant, with what was said. Not the phone's call history.",
  },
}

const STATES: Record<string, string> = {
  granted: "On",
  denied: "Not allowed on the phone",
  not_determined: "Not asked yet",
  off: "Off in the app",
  unavailable: "Not available",
}

/**
 * The phone behind a server of kind "device": what it is, whether it is in
 * a call, and which parts of it its app may use. Who can call its tools is
 * said here too, as it is wider than one conversation.
 */
export function DeviceCard({
  device,
  online,
  tokenHref,
}: {
  device: {
    model: string
    os: string
    appVersion: string
    capabilities: Record<string, string>
  }
  online: boolean
  /** The phone's token, where the owner shares voice keys or revokes it. */
  tokenHref: string
}) {
  return (
    <ListSection
      title="Your phone"
      description="Its tools run on the phone, and only while it is in a call. What the app may use is set on the phone; what an assistant may do with it is each tool's level, below."
      footer="Every assistant on a token with this server can call these tools while a call is on, not only the one you are talking to. All your claude.ai chats share one token, so Allowed for the location lets any of them read it then. The session log starts at Allowed."
      data-testid="device-card"
    >
      <List>
        <ListRow
          href={tokenHref}
          title={device.model}
          description={`${device.os} · PCP Voice ${device.appVersion}`}
          trailing={
            <Badge variant={online ? "default" : "secondary"}>
              {online ? "In a call" : "Not in a call"}
            </Badge>
          }
        />
        {Object.entries(GROUPS).map(([group, { label, about }]) => (
          <ListRow
            key={group}
            title={label}
            description={about}
            trailing={
              <span className="text-sm text-muted-foreground">
                {STATES[device.capabilities[group]] ?? STATES.unavailable}
              </span>
            }
          />
        ))}
      </List>
    </ListSection>
  )
}
