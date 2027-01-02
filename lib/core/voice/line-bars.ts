/**
 * The bars of line-config.ts, apart from it for the tools' schemas and the
 * page. A bar is never so low that a guess counts, nor so high that nothing
 * does.
 */
export const MIN_BAR = 0.5
export const MAX_BAR = 0.99
export const DEFAULT_BARS = { phoneBar: 0.95, modelBar: 0.8 } as const
