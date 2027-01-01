# Secrets: typing one into a page, and a secret's scope

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Browser](../../ARCHITECTURE.md#browser) and [A secret's
scope, and what an assistant may propose about
one](../../ARCHITECTURE.md#a-secrets-scope-and-what-an-assistant-may-propose-about-one).
Related rules: [lib/core/browser/CLAUDE.md](../../lib/core/browser/CLAUDE.md),
[lib/core/wrappers/CLAUDE.md](../../lib/core/wrappers/CLAUDE.md).

- A secret goes into a page (`lib/core/browser-secrets.ts`) only as the
  browser's `type` text `{"$secret": name}` (from an assistant's call,
  run_code or a wrapper's binding), never in another tool or argument, and
  only through `upstream.ts callBrowser`, which hands the browser a typer,
  never a value. `"part": "username"` types the login name the owner keeps
  with it instead (`secrets.ts readTypedLogin`), through the same gate,
  refused anywhere but the browser and not held, since the assistant may
  read it; a once allowance is one sign-in, both parts in the same tab
  within `SECRET_SIGN_IN_WINDOW_MS`, never more. The browser asks for it only at the moment of typing, for
  an input or textarea whose frame is the page's own origin; the typer lets
  it through only where the token has an allowance for that secret at that
  origin (once, an hour, or always while the origin is one of the secret's
  `SecretBrowserOrigin` sites), or else asks the owner (`secret_use`, with
  `noteOwnerAsked`), whose answer never changes a tool's level; an API
  endpoint's use of the secret never counts. A site may stand for its
  subdomains (`include_subdomains`): only within its own registrable
  domain by the public suffix list (`tldts`, `siteCovers`), never for an IP
  address, localhost or a public suffix, never across domains. It is typed
  with CDP `Input.insertText` once the field has the focus (in its frame,
  each frame around it and each shadow root around it). While a field holds
  it, as typed or as the page reformatted it (`browser/held.ts`, keyed
  hashes of the value and of its normalised form, white space and
  separators out and upper case, never the value), every answer shows it as
  `[secret: name]` and `screenshot` and `print_pdf` are refused (also while
  any frame's text shows a secret typed into one of the token's tabs, as
  `maskTyped` finds it: `held.ts typedShown`); a password field's value
  never shows, its snapshot `- text:` child included. For the life of the
  tab, every answer to the token masks each secret typed into any of its
  tabs wherever the text has it once normalised (`maskTyped`: a keyed
  rolling fingerprint, then an HMAC), whatever document the tab shows now.
  The value is scrubbed from answers and errors, and the request log has
  the secret's name and origin, never the value.
  `request_secret`, PCP's own tool (the browser's is its alias for one
  release), asks the owner to type a new one on PCP's page (with its login
  name, `username`), or to have PCP make a password or a token there
  (`generate`, its `format` `password`, `alphanumeric`, `hex` or
  `base64url`: `generate-password.ts`, a CSPRNG, in `decidePermission`,
  stored at once and never handed back; the owner reveals it under
  Secrets), or to take a value the token kept (`value_from`, #174:
  `{"$result": id}`, one of the requesting token's own results, pass-only
  too; never with `generate`, never for `totp`; `secret-from-result.ts`),
  and never writes over a name PCP holds. The request stores the handle's id,
  its source tool and length, never the value; the page shows where it came
  from and that the assistant never saw it, and the value is read only by
  `secrets.ts readSecretValueFromResult` (UTF-8 text, no hidden characters,
  within the secret length limit) in `decidePermission`, after the owner's
  yes, as a tool's arguments are by `resultOpener` and never through
  `refusePassOnly` (which stops the readers): a result that expired by then
  writes nothing and the outcome says so, and a typed value or recipe beside
  it is refused. `rotate_secret` takes it the same way. Its page keeps the
  sites out of a password manager's reach (boxes outside the login form,
  `data-1p-ignore`). An assistant changes a secret's sites only by
  proposing it (`change_secret_scope`, below; `update_secret_sites` is its
  alias for one release): the page shows the sites now, each change and
  lookalikes flagged unticked (`lookalike-sites.ts`), and makes only what
  the owner ticked. A secret with no site that is not anywhere, typed other
  than through a wrapper's place for it, asks every time (`outOfScope`:
  Once, or Always at this site, which adds the site; never an allowance
  for a while), as an anywhere one asks.
  Allowances are not exported; origins are, with their flag.
  `navigate`, `snapshot` and `tabs` open name the owner's secrets bound to
  the page's origin (`browser/sign-in-hint.ts`, louder at a password
  field) with the login name, note and TOTP companion the owner gave each
  (`secret.login_name` and `note`, encrypted under `secret:<id>:login` and
  `:note`, opened only in `secrets.ts`); never a value, and naming one
  grants nothing: typing it is still the gate above. Add a test for each
  new way in.
- A secret's scope (`lib/core/secret-scope.ts`, #162) is where it may be
  used: `secret_scope` rows (servers, endpoints, mail and calendar
  accounts, services, wrappers), whatever uses it now (the Google sign-in
  and the owner's settings too, which have no row; always in scope
  while it does), its sites, or `scope_anywhere`. Only the owner's pages
  widen it: the Secrets page's Scope, their own pick of a secret on a
  server's page (the use is the grant), or their yes to a proposal whose
  page showed one "also allows <secret> for <consumer>" per secret and
  consumer ticked, a wrapper's siblings included (`secret-scope-asks.ts`,
  `decidePermission`'s `alsoAllow`, then `keepAllowed`, which keeps only
  those); a linked repository's item the same way on its review
  (`repos/apply.ts resolveItem`'s `alsoAllows`, `applyItem`'s
  `alsoAllow`), and never by a change that applies by itself. It is checked in one place, `resolveSecretRef` with
  the use's `consumer` (`check` refuses naming `change_secret_scope`, `ask`
  is a proposal's, `granted` the owner's yes); a secret from before is
  worked out from its uses by the first request with the key
  (`ensureSecretScopes`; null reads as anywhere). run_<tier> programs get
  no secret: a wrapper's bindings are the way, through its place in the
  scope. An assistant proposes changes only through `edit_secret`,
  `rotate_secret`, `change_secret_scope` (Write) and `delete_secret`
  (Destructive), each a `secret_change` request (`secret-changes.ts`) that
  always asks, shows the secret before and after and what uses it, and
  writes only that while its `basis` holds (a new request once it moved);
  never a value to the assistant, never a managed kind. A rotation's value
  is typed on PCP's page or made there from a recipe, written through
  `updateSecret` (which clears the credential alerts of every use), and
  remakes the services that take it; a deletion waits until no blocking
  use remains, which the owner changes on its own page. Add a test for
  each new field an assistant can set and each new consumer
  (`secret-changes.test.ts`, `secret-scope.test.ts`).
