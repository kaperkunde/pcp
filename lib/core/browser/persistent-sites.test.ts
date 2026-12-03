import { describe, expect, it } from "vitest"

import {
  GOOGLE_SIGN_IN_SITES,
  parsePersistentSites,
  persistentSiteLabel,
  usesPersistentProfile,
} from "./persistent-sites"

// Which addresses open in the persistent profile (#205): the owner's sites,
// a host alone or with its subdomains within its registrable domain, the
// same rule as a secret's sites (browser-secrets.ts siteCovers).

describe("usesPersistentProfile", () => {
  const sites = [
    { host: "google.com", subdomains: true },
    { host: "intranet.example", subdomains: false },
  ]

  it("takes a site's own host and, with subdomains, the hosts under it", () => {
    expect(usesPersistentProfile(sites, "https://google.com/")).toBe(true)
    expect(
      usesPersistentProfile(sites, "https://accounts.google.com/signin"),
    ).toBe(true)
    expect(
      usesPersistentProfile(
        sites,
        "https://search.google.com/search-console?resource_id=x",
      ),
    ).toBe(true)
  })

  it("follows the host whatever the scheme and port", () => {
    expect(usesPersistentProfile(sites, "http://google.com:8080/")).toBe(true)
    expect(usesPersistentProfile(sites, "https://intranet.example:444/")).toBe(
      true,
    )
  })

  it("never takes a name that only ends in the same letters, or another domain", () => {
    expect(usesPersistentProfile(sites, "https://notgoogle.com/")).toBe(false)
    expect(usesPersistentProfile(sites, "https://google.com.evil.test/")).toBe(
      false,
    )
    expect(usesPersistentProfile(sites, "https://google.nl/")).toBe(false)
  })

  it("takes a host without subdomains alone", () => {
    expect(usesPersistentProfile(sites, "https://www.intranet.example/")).toBe(
      false,
    )
  })

  it("is false for what is no site, and for no sites", () => {
    expect(usesPersistentProfile(sites, "about:blank")).toBe(false)
    expect(usesPersistentProfile(sites, "data:text/html,hi")).toBe(false)
    expect(usesPersistentProfile(sites, "not an address")).toBe(false)
    expect(usesPersistentProfile([], "https://google.com/")).toBe(false)
  })

  it("takes the case and a trailing dot of a host as the same host", () => {
    expect(usesPersistentProfile(sites, "https://ACCOUNTS.Google.COM./")).toBe(
      true,
    )
  })
})

describe("the Google sign-in choice", () => {
  it("covers Google's sign-in and the sites it signs in on the way", () => {
    for (const address of [
      "https://accounts.google.com/v3/signin",
      "https://search.google.com/search-console",
      "https://myaccount.google.com/",
      "https://accounts.youtube.com/accounts/SetSID",
    ]) {
      expect(usesPersistentProfile(GOOGLE_SIGN_IN_SITES, address)).toBe(true)
    }

    expect(
      usesPersistentProfile(GOOGLE_SIGN_IN_SITES, "https://example.com/"),
    ).toBe(false)
  })
})

describe("parsePersistentSites", () => {
  it("reads hosts, addresses and *. for subdomains, lowercased and once each", () => {
    expect(
      parsePersistentSites([
        "Accounts.Google.com",
        "*.youtube.com",
        "https://intranet.example:8443/login",
        "accounts.google.com",
        "  ",
      ]),
    ).toEqual([
      { host: "accounts.google.com", subdomains: false },
      { host: "youtube.com", subdomains: true },
      { host: "intranet.example", subdomains: false },
    ])
  })

  it("keeps the subdomains box as given", () => {
    expect(
      parsePersistentSites([{ host: "google.com", subdomains: true }]),
    ).toEqual([{ host: "google.com", subdomains: true }])
  })

  it("refuses subdomains where they would leave one owner's names", () => {
    expect(() => parsePersistentSites(["*.com"])).toThrow(/subdomains/)
    expect(() => parsePersistentSites(["*.github.io"])).toThrow(/subdomains/)
    expect(() => parsePersistentSites(["*.localhost"])).toThrow(/subdomains/)
    expect(() =>
      parsePersistentSites([{ host: "10.0.0.1", subdomains: true }]),
    ).toThrow(/subdomains/)
  })

  it("takes an IP address or a single name as itself", () => {
    expect(parsePersistentSites(["127.0.0.2", "intranet"])).toEqual([
      { host: "127.0.0.2", subdomains: false },
      { host: "intranet", subdomains: false },
    ])
  })

  it("refuses what is not a host", () => {
    expect(() => parsePersistentSites(["exa mple.com"])).toThrow()
    expect(() => parsePersistentSites(["ftp://example.com"])).toThrow()
    expect(() =>
      parsePersistentSites(["https://user:pw@example.com"]),
    ).toThrow()
  })

  it("keeps the list short", () => {
    const many = Array.from({ length: 60 }, (_, i) => `site${i}.example`)
    expect(() => parsePersistentSites(many)).toThrow(/at most/)
  })
})

describe("persistentSiteLabel", () => {
  it("names a site the way the owner wrote it", () => {
    expect(persistentSiteLabel({ host: "google.com", subdomains: true })).toBe(
      "google.com and its subdomains",
    )
    expect(
      persistentSiteLabel({ host: "accounts.google.com", subdomains: false }),
    ).toBe("accounts.google.com")
  })
})
