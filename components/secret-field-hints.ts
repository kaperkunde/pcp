/**
 * Where an owner types a third-party secret (a key, a token, a password for
 * some other site), the browser or its password manager must not offer PCP's
 * own login password: the value is not a sign-in to PCP. These are the
 * attributes every such field takes (#222).
 *
 * They are not enough for Safari on a password field, so a one-line value is
 * a `SecretInput`, which is none; the others are textareas. The `data-*`
 * hints are the managers' own switches (1Password, LastPass, Bitwarden,
 * Dashlane and others).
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
