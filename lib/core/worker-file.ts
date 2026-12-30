import { existsSync } from "node:fs"
import path from "node:path"

/**
 * Where a worker thread's own file is. It is started by its path, not
 * bundled: the build carries it beside the app at the same path as here
 * (next.config.ts outputFileTracingIncludes). Null when it is not there.
 */
export function workerFile(name: string): string | null {
  const roots = [process.cwd()]

  if (process.argv[1]) {
    roots.push(path.dirname(process.argv[1]))
  }

  for (const root of roots) {
    const file = path.join(root, name)

    if (existsSync(file)) {
      return file
    }
  }

  return null
}
