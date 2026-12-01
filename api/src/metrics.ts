import type { RequestHandler } from "express"
import { Counter, Histogram, Registry } from "prom-client"

const registry = new Registry()
const labels = ["method", "route", "status_class"] as const

const requests = new Counter({
  name: "vizdiff_api_http_requests_total",
  help: "API requests by method, Express route template, and response status class.",
  labelNames: labels,
  registers: [registry],
})

const duration = new Histogram({
  name: "vizdiff_api_http_request_duration_seconds",
  help: "Time from API request arrival until response completion or disconnect.",
  labelNames: labels,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  registers: [registry],
})

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

export const observeApiRequest: RequestHandler = (req, res, next) => {
  const startedAt = process.hrtime.bigint()
  const method = methods.has(req.method) ? req.method : "OTHER"

  function record(statusClass: string): void {
    // Resolve the template after routing, even when an auth handler short-circuits the route.
    // Never fall back to an input URL: it could contain IDs, secrets, or unbounded paths.
    const path = (req.route as { path: unknown } | undefined)?.path
    const route = typeof path === "string" ? path : "unmatched"
    if (route === "/health" || route === "/version") {
      return
    }
    const values = { method, route, status_class: statusClass }
    requests.inc(values)
    duration.observe(values, Number(process.hrtime.bigint() - startedAt) / 1e9)
  }

  res.once("finish", () => record(`${Math.floor(res.statusCode / 100)}xx`))
  res.once("close", () => {
    if (!res.writableFinished) {
      record("aborted")
    }
  })
  next()
}

export const exposeApiMetrics: RequestHandler = async (_req, res) => {
  res.set("Content-Type", registry.contentType).send(await registry.metrics())
}
