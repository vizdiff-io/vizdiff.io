import express from "express"
import { EventEmitter, once } from "node:events"
import request from "supertest"
import { expect, it } from "vitest"

import { exposeApiMetrics, observeApiRequest } from "./metrics"

it("distinguishes failed responses from disconnects and excludes probes", async () => {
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
  app.get("/metrics", exposeApiMetrics)

  const server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    await request(server).get("/api/health").expect(503)
    await request(server).get("/api/version").expect(200)
    await request(server).get("/api/unavailable").expect(503)

    const disconnected = once(events, "disconnected")
    await expect(request(server).get("/api/stream")).rejects.toThrow("socket hang up")
    await disconnected

    const scrape = await request(server).get("/metrics").expect(200)
    expect(scrape.text).toContain(
      'vizdiff_api_http_requests_total{method="GET",route="/unavailable",status_class="5xx"} 1',
    )
    expect(scrape.text).toContain(
      'vizdiff_api_http_requests_total{method="GET",route="/stream",status_class="aborted"} 1',
    )
    expect(scrape.text).not.toMatch(/route="\/(?:health|version)"/)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
