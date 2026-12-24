import { expect, test } from "vitest"

import {
  loginNameHints,
  secretFieldHints,
} from "../components/secret-field-hints"

test("a secret's value field is a new password to the browser and ignored by managers", () => {
  expect(secretFieldHints.autoComplete).toBe("new-password")
  expect(secretFieldHints["data-1p-ignore"]).toBe(true)
  expect(secretFieldHints["data-lpignore"]).toBe("true")
  expect(secretFieldHints["data-bwignore"]).toBe(true)
  expect(secretFieldHints["data-form-type"]).toBe("other")
})

test("a secret's login name never pairs with PCP's own sign-in", () => {
  expect(loginNameHints.autoComplete).not.toBe("username")
  expect(loginNameHints.autoComplete).toBe("off")
  expect(loginNameHints["data-1p-ignore"]).toBe(true)
  expect(loginNameHints["data-lpignore"]).toBe("true")
  expect(loginNameHints["data-bwignore"]).toBe(true)
  expect(loginNameHints["data-form-type"]).toBe("other")
})
