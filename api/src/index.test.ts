import request from "supertest"
import { expect, describe, it, afterAll } from "vitest"

import { Database } from "./database"
import server from "./index"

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
    await request(server).get("/metrics").expect(200)

    const scrape = await request(server).get("/metrics").expect(200)
    expect(scrape.headers["content-type"]).toMatch(/^text\/plain/)
    expect(scrape.text).toContain(
      'vizdiff_api_http_requests_total{method="GET",route="/projects/:id",status_class="4xx"} 2',
    )
    expect(scrape.text).toContain(
      'vizdiff_api_http_request_duration_seconds_count{method="GET",route="/projects/:id",status_class="4xx"} 2',
    )
    expect(scrape.text).toContain(
      'vizdiff_api_http_requests_total{method="GET",route="unmatched",status_class="4xx"} 1',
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
