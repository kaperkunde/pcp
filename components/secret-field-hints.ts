/**
 * Where an owner types a third-party secret (a key, a token, a password for
 * some other site), the browser or its password manager must not offer PCP's
 * own login password: the value is not a sign-in to PCP. These are the
 * attributes every such field takes (#222).
 *
 * `new-password` says "this is a new password" to Chromium and Safari, which
 * fill no saved one there; the `data-*` hints are the managers' own switches
 * (1Password, LastPass, Bitwarden, Dashlane and others).
 */
export const secretFieldHints = {
  autoComplete: "new-password",
  autoCapitalize: "off",
  autoCorrect: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-lpignore": "true",
  "data-bwignore": true,
  "data-form-type": "other",
} as const

/**
 * The login name kept with a secret. Never `autocomplete="username"`, which
 * pairs with a password field as a sign-in to PCP itself, and no name or id
 * a manager reads as a user name.
 */
export const loginNameHints = {
  autoComplete: "off",
  autoCapitalize: "off",
  autoCorrect: "off",
  spellCheck: false,
  "data-1p-ignore": true,
  "data-lpignore": "true",
  "data-bwignore": true,
  "data-form-type": "other",
} as const
