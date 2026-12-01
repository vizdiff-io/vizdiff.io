import express from "express"
import { EventEmitter, once } from "node:events"
import { createServer as createTcpServer, type AddressInfo } from "node:net"
import request from "supertest"
import { expect, it } from "vitest"

import { DatabasePool } from "./databasePool"
import { createApiMetricsServer, observeApiRequest, recordGitLabStatusPost } from "./metrics"

it("serves standard HTTP, identity, runtime, and domain metrics", async () => {
  const app = express()
  const router = express.Router()
  const events = new EventEmitter()
  router.get("/health", (_req, res) => {
    res.sendStatus(503)
  })
  router.get("/version", (_req, res) => {
    res.sendStatus(200)
  })
  router.get("/unavailable", (_req, res) => {
    res.sendStatus(503)
  })
  router.get("/stream", (_req, res) => {
    res.once("close", () => events.emit("disconnected"))
    res.destroy()
  })
  app.use("/api", observeApiRequest, router)
  router.post("/upload/storybook", (req, res) => {
    res.sendStatus(Number(req.query.code))
  })

  const server = app.listen(0, "127.0.0.1")
  const metricsServer = createApiMetricsServer().listen(0, "127.0.0.1")
  await Promise.all([once(server, "listening"), once(metricsServer, "listening")])
  try {
    await request(server).get("/api/health").expect(503)
    await request(server).get("/api/version").expect(200)
    await request(server).get("/api/unavailable").expect(503)

    const disconnected = once(events, "disconnected")
    await expect(request(server).get("/api/stream")).rejects.toThrow("socket hang up")
    await disconnected

    for (const code of [200, 400, 401, 403, 503]) {
      await request(server).post(`/api/upload/storybook?code=${code}`).expect(code)
    }
    // Accept TCP then disconnect before PostgreSQL startup, driving the checkout
    // error path rather than the query logger or idle-client error event.
    const brokenDatabase = createTcpServer((socket) => socket.destroy()).listen(0, "127.0.0.1")
    await once(brokenDatabase, "listening")
    const { port } = brokenDatabase.address() as AddressInfo
    const pool = new DatabasePool({ host: "127.0.0.1", port, connectionTimeoutMillis: 1000 })
    try {
      const error = await new Promise<Error | undefined>((resolve) => {
        pool.connect((err) => resolve(err))
      })
      expect(error).toBeInstanceOf(Error)
    } finally {
      await pool.end()
      await new Promise<void>((resolve) => brokenDatabase.close(() => resolve()))
    }
    recordGitLabStatusPost("ok")
    recordGitLabStatusPost("error")

    const scrape = await request(metricsServer).get("/metrics").expect(200)
    expect(scrape.text).toMatch(
      /http_server_request_duration_seconds_bucket\{le="0.005",[^}]+,method="GET",route="\/api\/unavailable",code="503"\}/,
    )
    expect(scrape.text).toMatch(
      /http_server_request_duration_seconds_count\{[^}]+,method="GET",route="\/api\/stream",code="499"\} 1/,
    )
    const identity = `service_name="${process.env.SERVICE_NAME ?? "vizdiff"}",version="${process.env.VIZDIFF_VERSION ?? "dev"}"`
    expect(scrape.text).toContain(`service_build_info{${identity}} 1`)
    const samples = scrape.text.split("\n").filter((line) => line && !line.startsWith("#"))
    expect(samples.filter((line) => !line.includes("service_name="))).toEqual([])
    expect(scrape.text).toContain(`vizdiff_api_process_start_time_seconds{${identity}}`)
    expect(scrape.text).toContain(`vizdiff_api_db_errors_total{${identity}} 1`)
    expect(scrape.text).toContain(
      `vizdiff_api_gitlab_status_posts_total{outcome="ok",${identity}} 1`,
    )
    expect(scrape.text).toContain(
      `vizdiff_api_gitlab_status_posts_total{outcome="error",${identity}} 1`,
    )
    for (const [outcome, count] of [
      ["accepted", 1],
      ["invalid", 1],
      ["auth_rejected", 2],
      ["error", 1],
    ]) {
      expect(scrape.text).toContain(
        `vizdiff_api_uploads_total{outcome="${outcome}",${identity}} ${count}`,
      )
    }
  } finally {
    server.closeAllConnections()
    metricsServer.closeAllConnections()
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => metricsServer.close(() => resolve())),
    ])
  }
})
