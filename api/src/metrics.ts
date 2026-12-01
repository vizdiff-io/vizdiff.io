import type { RequestHandler } from "express"
import { createServer } from "node:http"
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client"

const registry = new Registry()
registry.setDefaultLabels({
  service_name: process.env.SERVICE_NAME ?? "vizdiff",
  version: process.env.VIZDIFF_VERSION ?? "dev",
})
collectDefaultMetrics({ register: registry, prefix: "vizdiff_api_" })

new Gauge({
  name: "service_build_info",
  help: "Build identity of the running VizDiff API. The value is always 1.",
  registers: [registry],
}).set(1)

const duration = new Histogram({
  name: "http_server_request_duration_seconds",
  help: "Time from arrival at the HTTP API until response completion or disconnect.",
  labelNames: ["method", "route", "code"],
  registers: [registry],
})

const uploads = new Counter({
  name: "vizdiff_api_uploads_total",
  help: "Storybook upload requests by outcome.",
  labelNames: ["outcome"],
  registers: [registry],
})

const gitlabStatusPosts = new Counter({
  name: "vizdiff_api_gitlab_status_posts_total",
  help: "GitLab commit status posting attempts from the API by outcome.",
  labelNames: ["outcome"],
  registers: [registry],
})

const dbErrors = new Counter({
  name: "vizdiff_api_db_errors_total",
  help: "PostgreSQL connection checkout, query, and pool errors observed by the API.",
  registers: [registry],
})

for (const outcome of ["accepted", "auth_rejected", "invalid", "error"]) {
  uploads.labels(outcome).inc(0)
}
for (const outcome of ["ok", "error"]) {
  gitlabStatusPosts.labels(outcome).inc(0)
}

export function recordGitLabStatusPost(outcome: "ok" | "error"): void {
  gitlabStatusPosts.inc({ outcome })
}

export function recordDbError(): void {
  dbErrors.inc()
}

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

function recordUpload(code: number): void {
  if (code >= 200 && code < 300) {
    uploads.inc({ outcome: "accepted" })
  } else if (code === 401 || code === 403) {
    uploads.inc({ outcome: "auth_rejected" })
  } else if (code >= 400 && code < 499) {
    uploads.inc({ outcome: "invalid" })
  } else {
    uploads.inc({ outcome: "error" })
  }
}

export const observeApiRequest: RequestHandler = (req, res, next) => {
  const startedAt = process.hrtime.bigint()
  const method = methods.has(req.method) ? req.method : "OTHER"

  function record(code: number): void {
    // Use only the matched template, never a URL containing variable or sensitive data.
    const path = (req.route as { path: unknown } | undefined)?.path
    const route = typeof path === "string" ? `/api${path === "/" ? "" : path}` : "unmatched"
    duration.observe(
      { method, route, code: String(code) },
      Number(process.hrtime.bigint() - startedAt) / 1e9,
    )
    if (method === "POST" && path === "/upload/storybook") {
      recordUpload(code)
    }
  }

  res.once("finish", () => record(res.statusCode))
  res.once("close", () => {
    if (!res.writableFinished) {
      record(499)
    }
  })
  next()
}

export function createApiMetricsServer(): ReturnType<typeof createServer> {
  return createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404).end()
      return
    }
    void registry.metrics().then(
      (body) => res.writeHead(200, { "Content-Type": registry.contentType }).end(body),
      () => res.writeHead(500).end("metrics collection failed"),
    )
  })
}
