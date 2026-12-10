import type { VaultContext } from "../context"
import { invalid } from "../errors"
import { getSetting, setSetting } from "../settings"
import { browserLanguages, hostLocale } from "./launch"

/**
 * The browser's time zone and language (#205): the owner's, from the
 * Browser page, else the machine's. A container's is often UTC and
 * American English whatever the owner's home is, which a site that checks
 * its visitors weighs against the address they come from. Both are read as
 * the browser starts: saving them closes it, with its sign-ins saved, and
 * the next page opened starts it with them.
 */

export const SETTING_BROWSER_REGION = "browserRegion"

/** The owner's choice: null for the machine's own. */
export type BrowserRegionSetting = {
  timeZone: string | null
  locale: string | null
}

/** What the browser starts with. */
export type ResolvedRegion = {
  timeZone: string
  /** Chromium's languages (launch.ts browserLanguages). */
  languages: string[]
  /** LANG for Chromium where the owner chose a language; null keeps the machine's. */
  lang: string | null
}

export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** A language tag as Linux's locale: nl-NL is nl_NL.UTF-8. */
export function posixLang(tag: string): string {
  return `${tag.replace("-", "_")}.UTF-8`
}

export function resolveRegion(
  setting: BrowserRegionSetting,
  host: { timeZone: string; locale: string } = {
    timeZone: hostTimeZone(),
    locale: hostLocale(),
  },
): ResolvedRegion {
  const languages = browserLanguages(setting.locale ?? host.locale)

  return {
    timeZone: setting.timeZone ?? host.timeZone,
    languages,
    lang: setting.locale ? posixLang(languages[0]!) : null,
  }
}

function knownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** The owner's input checked: a known time zone, a language and region. */
export function checkBrowserRegion(input: {
  timeZone: string
  locale: string
}): BrowserRegionSetting {
  const zone = input.timeZone.trim()
  const tag = input.locale.trim()

  if (zone && !knownTimeZone(zone)) {
    throw invalid(
      `"${zone.slice(0, 60)}" is not a time zone PCP knows: write it as in the tz database, like Europe/Amsterdam.`,
    )
  }

  let locale: string | null = null

  if (tag) {
    let parsed: Intl.Locale | null = null

    try {
      parsed = new Intl.Locale(tag)
    } catch {
      parsed = null
    }

    const written = parsed
      ? parsed.region
        ? `${parsed.language}-${parsed.region}`
        : parsed.language
      : ""

    if (
      !parsed ||
      written.toLowerCase() !== tag.toLowerCase() ||
      browserLanguages(written)[0] !== written
    ) {
      throw invalid(
        `"${tag.slice(0, 60)}" is not a language PCP knows: write a language and its region, like nl-NL or en-GB.`,
      )
    }

    locale = written
  }

  return {
    timeZone: zone
      ? new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions()
          .timeZone
      : null,
    locale,
  }
}

export async function readBrowserRegion(
  ctx: VaultContext,
): Promise<BrowserRegionSetting> {
  const stored = await getSetting(ctx, SETTING_BROWSER_REGION)

  if (!stored) return { timeZone: null, locale: null }

  try {
    const value = JSON.parse(stored) as Partial<BrowserRegionSetting>
    return checkBrowserRegion({
      timeZone: typeof value.timeZone === "string" ? value.timeZone : "",
      locale: typeof value.locale === "string" ? value.locale : "",
    })
  } catch {
    return { timeZone: null, locale: null }
  }
}

export async function saveBrowserRegion(
  ctx: VaultContext,
  input: { timeZone: string; locale: string },
): Promise<BrowserRegionSetting> {
  const setting = checkBrowserRegion(input)
  await setSetting(
    ctx,
    SETTING_BROWSER_REGION,
    setting.timeZone || setting.locale ? JSON.stringify(setting) : null,
  )
  return setting
}
