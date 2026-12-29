/**
 * Where the dev server's own HTTPS listeners go during the suite
 * (PCP_HTTP_PORT and PCP_HTTPS_PORT in playwright.config.ts): above 1024, so
 * no root is needed, and away from anything a developer runs.
 */
export const E2E_EDGE_HTTP_PORT = 18080
export const E2E_EDGE_HTTPS_PORT = 18443

/**
 * Where the fake upstream answers as GitHub's latest release during the
 * suite (PCP_RELEASES_URL in playwright.config.ts): a fixed port, because the
 * dev server's environment is set before any spec starts the upstream.
 */
export const E2E_RELEASES_PORT = 18090
export const E2E_RELEASES_URL = `http://127.0.0.1:${E2E_RELEASES_PORT}/releases/latest`

/**
 * Where pcp.gg's relay (@kaperkunde/pcpgg-protocol/relay) takes PCP's
 * connection during the suite (PCP_PCPGG_RELAY_URL in playwright.config.ts):
 * the pcpgg project starts it on this port, and nothing answers there
 * otherwise.
 */
export const E2E_PCPGG_RELAY_PORT = 18092
export const E2E_PCPGG_RELAY_URL = `ws://127.0.0.1:${E2E_PCPGG_RELAY_PORT}/v1/connect`

/**
 * Where the fake GitHub (e2e/fixtures/github.ts) answers during the suite
 * (PCP_GITHUB_API_URL and PCP_GITHUB_URL in playwright.config.ts): the
 * repositories project starts it on this port, and nothing answers there
 * otherwise, so linked repositories never reach GitHub.
 */
export const E2E_GITHUB_PORT = 18094
export const E2E_GITHUB_URL = `http://127.0.0.1:${E2E_GITHUB_PORT}`

/**
 * Where a fake Orq answers with its lists of models (PCP_ORQ_API_URL in
 * playwright.config.ts): voice-settings.spec.ts starts it on this port, and
 * nothing answers there otherwise.
 */
export const E2E_ORQ_PORT = 18096
export const E2E_ORQ_URL = `http://127.0.0.1:${E2E_ORQ_PORT}`

/**
 * Where hosted.spec.ts serves its own PCP (PCP_EDITION=hosted), apart from
 * the suite's self-hosted one.
 */
export const E2E_HOSTED_PORT = 18098
