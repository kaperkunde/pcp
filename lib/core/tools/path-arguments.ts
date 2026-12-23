import { isResultHandle } from "./validate"

/**
 * A kept file's handle where an MCP server's tool wants a path
 * (`media_path`, `filePath`, `file_paths`). PCP puts a file's bytes in as
 * base64, which no path is, so such a call only sends the whole file to be
 * turned down. These are found before anything is sent or the owner asked,
 * and the refusal says how the file gets to where the server reads it.
 *
 * Only a tool's own top-level arguments are looked at, by name, and never one
 * that says it takes base64. A handle with an `as` is the assistant's own
 * choice of form and passes, so a tool named misleadingly can still be used.
 */

const PATH_NAME = /(?:^|[_-])paths?$/i
const PATH_NAME_CAMEL = /[a-z0-9]Paths?$/
const TAKES_CONTENT = /base64|b64|data[ -]?ur[il]/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The path arguments given a handle, each with the result ids it names. */
export function handlesAtPaths(
  schema: unknown,
  args: Record<string, unknown>,
): Array<{ name: string; ids: string[] }> {
  const properties =
    isRecord(schema) && isRecord(schema.properties) ? schema.properties : {}

  return Object.entries(args).flatMap(([name, value]) => {
    if (!PATH_NAME.test(name) && !PATH_NAME_CAMEL.test(name)) {
      return []
    }

    const ids = (Array.isArray(value) ? value : [value]).flatMap((item) =>
      isResultHandle(item) && (item as { as?: string }).as === undefined
        ? [(item as { $result: string }).$result]
        : [],
    )

    return ids.length > 0 &&
      !TAKES_CONTENT.test(
        `${name} ${JSON.stringify(Object.hasOwn(properties, name) ? properties[name] : null)}`,
      )
      ? [{ name, ids }]
      : []
  })
}

export function pathProblem(name: string): string {
  return `"${name}" takes a path, and a kept file's handle would arrive there as the file's content in base64`
}

export const PATH_HINT =
  'Put the file where the server reads it first, then pass its path as text: put_file on the PCP service that runs the server (search finds it) answers the path to pass, or save_file into a plain storage folder the server reads from. With neither, the owner can add a files folder to the service\'s definition: the folder the server takes files from. Only if this argument really takes a file\'s content, give the handle with "as": "base64".'
