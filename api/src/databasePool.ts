import pg, { type PoolClient } from "pg"

import { recordDbError } from "./metrics"

type ConnectCallback = Parameters<pg.Pool["connect"]>[0]

export class DatabasePool extends pg.Pool {
  override connect(): Promise<PoolClient>
  override connect(callback: ConnectCallback): void
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    // TypeORM checks out connections before entering its query-error logging path.
    if (callback != undefined) {
      super.connect((error, client, release) => {
        if (error != undefined) {
          recordDbError()
        }
        callback(error, client, release)
      })
      return
    }
    return super.connect().catch((error: unknown) => {
      recordDbError()
      throw error
    })
  }
}
