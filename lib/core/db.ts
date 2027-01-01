import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3"

import { PrismaClient } from "@/lib/generated/prisma/client"

import { databaseUrl } from "./data-dir"

/**
 * The one database handle. Lazy, so the data directory is read when the
 * first query runs rather than when the module loads (tests point
 * PCP_DATA_DIR at a scratch directory first). A host that embeds lib/core
 * with another database swaps this module: nothing else in lib/core opens a
 * connection.
 */
const globalForPrisma = globalThis as unknown as {
  pcpPrisma: PrismaClient | undefined
}

/**
 * Set on every connection the client opens. SQLite keeps a deleted row's
 * bytes in the page it sat in, or in a free page, until something writes
 * over them; with secure_delete ON (not FAST, which leaves free-list pages
 * as they were) it writes zeros over them as it deletes, so what the owner
 * removes does not linger in the file. The write-ahead log keeps the older
 * page until a checkpoint: lib/core/cleanup/space.ts truncates it.
 */
export const CONNECTION_PRAGMAS = "PRAGMA secure_delete = ON;"

/** What the adapter hands Prisma for a connection. */
type Connection = Awaited<ReturnType<PrismaBetterSqlite3["connect"]>>

/**
 * Gives everything on the connection its turn, in the order it came. The
 * whole process shares one connection, and the adapter makes only
 * transactions wait for each other: a statement on its own would run inside
 * whichever transaction is open, and be undone with it after its caller was
 * told it was written. Here it waits for the open transaction to end, reads
 * included, so none answers rows that are undone after. A transaction's own
 * statements run on the object startTransaction answers and do not wait,
 * which is why code inside one uses its `tx`: a `db()` there waits for the
 * transaction it is in, until that runs out of time.
 */
function takeTurns(connection: Connection): void {
  let last: Promise<void> = Promise.resolve()

  /** Waits for the turns before this one; answers what ends it. */
  async function turn(): Promise<() => void> {
    const before = last
    let end!: () => void
    last = new Promise((resolve) => {
      end = resolve
    })
    await before
    return end
  }

  function inTurn<A extends unknown[], T>(
    run: (...args: A) => Promise<T>,
  ): (...args: A) => Promise<T> {
    return async (...args) => {
      const end = await turn()

      try {
        return await run(...args)
      } finally {
        end()
      }
    }
  }

  connection.queryRaw = inTurn(connection.queryRaw.bind(connection))
  connection.executeRaw = inTurn(connection.executeRaw.bind(connection))
  connection.executeScript = inTurn(connection.executeScript.bind(connection))

  const start = connection.startTransaction.bind(connection)
  connection.startTransaction = async (isolationLevel) => {
    const end = await turn()

    try {
      const transaction = await start(isolationLevel)
      const commit = transaction.commit.bind(transaction)
      const rollback = transaction.rollback.bind(transaction)
      // Prisma calls one of the two however a transaction ends (also when
      // it runs out of time), after the COMMIT or ROLLBACK itself.
      transaction.commit = () => commit().finally(end)
      transaction.rollback = () => rollback().finally(end)
      return transaction
    } catch (error) {
      end()
      throw error
    }
  }
}

function adapterFactory(): PrismaBetterSqlite3 {
  return new PrismaBetterSqlite3(
    { url: databaseUrl(), timeout: 5000 },
    { timestampFormat: "iso8601" },
  )
}

function create(): PrismaClient {
  const factory = adapterFactory()
  // The adapter has no hook of its own for a new connection: every one it
  // hands Prisma runs the pragmas first, then takes turns. The data
  // directory is read for each, so a client that was disconnected (resetDb)
  // opens the database that is there now.
  factory.connect = async () => {
    const adapter = await adapterFactory().connect()
    await adapter.executeScript(CONNECTION_PRAGMAS)
    takeTurns(adapter)
    return adapter
  }

  return new PrismaClient({ adapter: factory })
}

export function db(): PrismaClient {
  // One client per process, on globalThis: the routes, the pages and
  // instrumentation are bundled apart, each with its own copy of this module
  // (and Next's dev server evaluates it again on hot reload). A second
  // connection would not take turns with the first: its write would hold up
  // the whole process until SQLite gives up on the lock.
  globalForPrisma.pcpPrisma ??= create()
  return globalForPrisma.pcpPrisma
}

/**
 * Tests: closes the connection, so the next query opens the database of the
 * data directory as it is then. The client stays: it holds the queries it
 * compiled, and compiling them again for every test was about a sixth of
 * what the tests of the core cost.
 */
export async function resetDb(): Promise<void> {
  await globalForPrisma.pcpPrisma?.$disconnect()
}
