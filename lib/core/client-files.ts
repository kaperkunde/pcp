import type { VaultContext } from "./context"
import { invalid, PcpError } from "./errors"
import { addressCheckFor } from "./fetch/fetch"
import { sentMediaType } from "./file-links"
import { AddressBlockedError } from "./openapi/address"
import { describeFetchError, discard, readCapped } from "./openapi/http"
import { send } from "./openapi/transport"
import { loadResourceLimits } from "./resources/state"
import { keepBytes, type KeptResult } from "./tool-results"

/**
 * A file attached to the conversation in ChatGPT, taken into PCP without its
 * bytes passing through the model. ChatGPT fills in a tool's argument that
 * the tool lists in `_meta["openai/fileParams"]` with a reference to the
 * attachment: a temporary address to download it from, an id, and sometimes
 * its type and name. PCP downloads the file and keeps it as the token's own
 * result, as an upload by link becomes one.
 *
 * The reference comes through the model, so it is untrusted: the address is
 * read only at OpenAI's file host over https, each redirect is held to the
 * same rule, and every address the name resolves to must be public and not
 * PCP's own (openapi/transport.ts checks the one the socket connects to).
 * The address is a credential for the file: it is never logged, stored or
 * repeated in an answer or an error. The file's id is not used for anything:
 * it is no proof of a right to the file.
 */

/** The `_meta` key by which ChatGPT knows which arguments take a file. */
export const FILE_PARAMS_META = "openai/fileParams"

/** The domain whose hosts serve ChatGPT's files. */
const FILE_DOMAIN = "oaiusercontent.com"

/** The whole download, redirects included. */
export const CLIENT_FILE_TIMEOUT_MS = 45_000
export const MAX_CLIENT_FILE_REDIRECTS = 3

const REDIRECTS = new Set([301, 302, 303, 307, 308])
/** What ChatGPT's file host answers once a temporary address ran out. */
const EXPIRED = new Set([401, 403, 404, 410])
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/

/** What to do instead, when an attachment cannot be taken this way. */
export const CLIENT_FILE_FALLBACK =
  "If that does not work, get the file from the owner with create_upload_link."

/** A file reference as ChatGPT fills it in. */
export type ClientFile = {
  download_url: string
  file_id: string
  mime_type?: string
  file_name?: string
}

/** The address, when it is one of ChatGPT's file host; null otherwise. */
export function clientFileUrl(address: string, base?: URL): URL | null {
  let url: URL

  try {
    url = new URL(address, base)
  } catch {
    return null
  }

  return url.protocol === "https:" &&
    url.port === "" &&
    !url.username &&
    !url.password &&
    url.hostname.endsWith(`.${FILE_DOMAIN}`)
    ? url
    : null
}

async function download(
  file: ClientFile,
  max: number,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; contentType: string | null }> {
  let url = clientFileUrl(file.download_url)

  if (!url) {
    throw invalid(
      `download_url is not an address of ChatGPT's file host (https, under ${FILE_DOMAIN}), the only place this tool downloads from. Pass the attachment itself as file and let ChatGPT fill in its address. ${CLIENT_FILE_FALLBACK}`,
    )
  }

  for (let hop = 0; ; hop++) {
    const response = await send(
      url.toString(),
      { headers: { accept: "*/*" }, signal },
      { publicOnly: true, addressCheck: addressCheckFor(false) },
    )

    if (REDIRECTS.has(response.status)) {
      await discard(response)
      const next = clientFileUrl(response.headers.get("location") ?? "", url)

      if (!next || hop >= MAX_CLIENT_FILE_REDIRECTS) {
        throw new PcpError(
          "upstream",
          `ChatGPT's file host redirected ${next ? "too many times" : "to an address PCP does not download from"}. ${CLIENT_FILE_FALLBACK}`,
        )
      }

      url = next
      continue
    }

    if (response.status !== 200) {
      await discard(response)
      throw new PcpError(
        "upstream",
        EXPIRED.has(response.status)
          ? `ChatGPT's file host no longer gives out this file (HTTP ${response.status}): its temporary address has probably expired. Call import_file again with the attachment for a fresh one. ${CLIENT_FILE_FALLBACK}`
          : `ChatGPT's file host answered HTTP ${response.status}. ${CLIENT_FILE_FALLBACK}`,
      )
    }

    const tooLarge = () =>
      invalid(
        `The file is larger than PCP keeps of one (${max.toLocaleString("en")} bytes). The owner can raise that in PCP's settings, under Resources.`,
      )

    if (Number(response.headers.get("content-length") ?? 0) > max) {
      await discard(response)
      throw tooLarge()
    }

    const { bytes, truncated } = await readCapped(response, max)

    if (truncated) {
      throw tooLarge()
    }

    return { bytes, contentType: response.headers.get("content-type") }
  }
}

/** Downloads an attached file and keeps it as a result of the token's. */
export async function importClientFile(
  ctx: VaultContext,
  input: { tokenId: string; file: ClientFile; signal?: AbortSignal },
): Promise<KeptResult> {
  const { file } = input
  const { fileBytes } = await loadResourceLimits()
  const timeout = AbortSignal.timeout(CLIENT_FILE_TIMEOUT_MS)
  let downloaded: Awaited<ReturnType<typeof download>>

  try {
    downloaded = await download(
      file,
      fileBytes,
      input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    )
  } catch (error) {
    if (error instanceof PcpError) {
      throw error
    }

    throw new PcpError(
      "upstream",
      error instanceof AddressBlockedError
        ? "ChatGPT's file host resolves to a private or local address here, which PCP does not download from."
        : `ChatGPT's file host could not be read: ${describeFetchError(error, CLIENT_FILE_TIMEOUT_MS)}. ${CLIENT_FILE_FALLBACK}`,
    )
  }

  const name = file.file_name ?? null

  return keepBytes(ctx, {
    tokenId: input.tokenId,
    serverId: null,
    toolName: "import_file",
    bytes: downloaded.bytes,
    mediaType: sentMediaType({
      asked: MEDIA_TYPE.test(file.mime_type ?? "") ? file.mime_type! : "",
      contentType: downloaded.contentType,
      name,
      bytes: downloaded.bytes,
    }),
    name,
  })
}
