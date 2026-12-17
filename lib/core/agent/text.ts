/** Text the owner's AI agent wrote or reads, made safe to show (#237). */

/** Characters that do not show on screen, and controls but tab and newline. */
export const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f­؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￻]/g

/** Text the model wrote, as the owner reads it: visible characters, cut. */
export function cleanText(text: string, max: number): string {
  const clean = text.replace(HIDDEN, "").trim()
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean
}

/** Text on one line: runs of white space as one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}
