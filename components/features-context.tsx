"use client"

import { createContext, useContext, type ReactNode } from "react"

import type { Feature, FeatureTable } from "@/lib/core/edition"

/**
 * Which features this PCP has (lib/core/edition.ts), for client
 * components: the dashboard layout reads `features()` on the server and
 * hands the table down here; never `NEXT_PUBLIC_`. Hiding a feature here is
 * for the page only: the server refuses it where it would run.
 *
 * Outside the provider every feature reads as on, as a self-hosted PCP has
 * them.
 */
const ALL_ON = {
  browser: true,
  publishedPages: true,
  fileSharing: true,
  privateAddresses: true,
  updates: true,
  hostSettings: true,
  sandbox: true,
  ssh: true,
  services: true,
} satisfies Record<Feature, boolean>

const Features = createContext<FeatureTable>(ALL_ON)

export function FeaturesProvider({
  features,
  children,
}: {
  features: FeatureTable
  children: ReactNode
}) {
  return <Features.Provider value={features}>{children}</Features.Provider>
}

/** Every feature, on or off. */
export function useFeatures(): FeatureTable {
  return useContext(Features)
}

/** Whether this PCP has the feature. */
export function useFeature(name: Feature): boolean {
  return useContext(Features)[name]
}
