import request from "supertest"
import { expect, describe, it, afterAll } from "vitest"

import { Database } from "./database"
import server, { metricsServer } from "./index"

describe("app", () => {
  it("should have a correctly configured test environment", () => {
    expect(process.env.NODE_ENV).toBe("test")
    expect(process.env.PORT).toBe("0")
  })

  it("GET /api", async () => {
    const response = await request(server).get("/api")
    expect(response.status).toBe(200)
    expect(response.body.uptime).toBeGreaterThan(0)
  })

  it("exposes bounded request metrics without counting scrapes", async () => {
    await request(server).get("/api/projects/private-123?token=secret")
    await request(server).get("/api/projects/private-456?token=secret")
    await request(server).get("/api/unknown-private-path")
    await request(server).get("/metrics").expect(404)
    await request(metricsServer).get("/metrics").expect(200)

    const scrape = await request(metricsServer).get("/metrics").expect(200)
    expect(scrape.headers["content-type"]).toMatch(/^text\/plain/)
    expect(scrape.text).toMatch(
      /http_server_request_duration_seconds_count\{[^}]+,method="GET",route="\/api\/projects\/:id",code="401"\} 2/,
    )
    expect(scrape.text).toMatch(
      /http_server_request_duration_seconds_count\{[^}]+,method="GET",route="unmatched",code="404"\} 1/,
    )
    expect(scrape.text).not.toMatch(/private-|secret|route="\/metrics"/)
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })

    try {
      const db = await Database()
      if (db.isInitialized) {
        await db.destroy()
      }
    } catch (err) {
      // Do nothing
      void err
    }
  })
})
