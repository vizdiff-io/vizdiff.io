import type { JWTPayload } from "jose"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DefaultRequest, DefaultResponse } from "../types"
import { uploadStorybook } from "./upload"

const mocks = vi.hoisted(() => {
  const save = vi.fn().mockResolvedValue(undefined)
  const db = { getRepository: vi.fn(() => ({ save })) }
  return {
    db,
    save,
    database: vi.fn().mockResolvedValue(db),
    verify: vi.fn(),
    resolveProject: vi.fn(),
    getProjectByToken: vi.fn(),
    showProject: vi.fn(),
    showCommit: vi.fn(),
    showPipeline: vi.fn(),
    showMergeRequest: vi.fn(),
    editStatus: vi.fn(),
    s3Upload: vi.fn(),
    uploadDone: vi.fn().mockResolvedValue({}),
    createScreenshotTest: vi.fn(),
  }
})

vi.mock("../database", () => ({ Database: mocks.database }))
vi.mock("../authenticate", () => ({ getProjectByToken: mocks.getProjectByToken }))
vi.mock("../gitlabOidcProjects", () => ({ resolveOidcProject: mocks.resolveProject }))
vi.mock("../gitlabOidc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gitlabOidc")>()),
  verifyGitLabIdToken: mocks.verify,
}))
vi.mock("../environment", () => ({
  APP_URL: "https://vizdiff.example.com",
  ENABLE_VCS_STATUS: true,
  GITHUB_ENABLED: false,
  GITLAB_HOST: "https://gitlab.com",
  S3_BUCKET_NAME: "test-uploads",
}))
vi.mock("@gitbeaker/rest", () => ({
  Gitlab: class {
    Projects = { show: mocks.showProject }
    Commits = { show: mocks.showCommit, editStatus: mocks.editStatus }
    Pipelines = { show: mocks.showPipeline }
    MergeRequests = { show: mocks.showMergeRequest }
  },
}))
vi.mock("../github", () => ({
  getInstallationForOrg: vi.fn(),
  getOctokitForInstallation: vi.fn(),
}))
vi.mock("../log", () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  return { log: { ...logger, child: vi.fn(() => logger) } }
})
vi.mock("../s3", () => ({ s3Client: vi.fn(() => ({})), deleteObjectsByPrefixes: vi.fn() }))
vi.mock("../screenshotTests", () => ({ createScreenshotTest: mocks.createScreenshotTest }))
vi.mock("@aws-sdk/lib-storage", () => ({
  Upload: class {
    constructor(input: unknown) {
      mocks.s3Upload(input)
    }
    done = mocks.uploadDone
  },
}))

const sha = "a".repeat(40)
const baseSha = "b".repeat(40)
const project = {
  id: 7,
  key: "ui",
  repoId: 42,
  repoUrl: "https://gitlab.com/example/site",
  vcsProvider: "gitlab",
  gitlabHost: "https://gitlab.com",
  user: { id: 3 },
}

function claims(overrides: JWTPayload = {}): JWTPayload {
  return {
    project_id: "42",
    project_path: "example/site",
    sha,
    ref: "feature",
    ref_type: "branch",
    ref_protected: false,
    pipeline_source: "merge_request_event",
    pipeline_id: "91",
    ...overrides,
  }
}

async function upload({
  headers = {},
  query = {},
}: {
  headers?: Record<string, string>
  query?: Record<string, string>
} = {}) {
  const values: Record<string, string> = {
    "content-length": "123",
    authorization: "Bearer signed-token",
    "x-vizdiff-commit-sha": sha,
    "x-vizdiff-branch": "feature",
    "x-vizdiff-base-commit-sha": baseSha,
    "x-vizdiff-base-branch": "main",
    "x-vizdiff-pr-number": "19",
    ...headers,
  }
  const req = { query, header: (name: string) => values[name] } as DefaultRequest
  const res = { status: vi.fn(), json: vi.fn() }
  res.status.mockReturnValue(res)
  await uploadStorybook(req, res as unknown as DefaultResponse)
  return res
}

function expectNoUpload() {
  expect(mocks.s3Upload).not.toHaveBeenCalled()
  expect(mocks.createScreenshotTest).not.toHaveBeenCalled()
  expect(mocks.save).not.toHaveBeenCalled()
}

describe("storybook upload authentication boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.showCommit.mockReset()
    mocks.showPipeline.mockReset()
    vi.stubEnv("GITLAB_OIDC_AUTO_CREATE", "example/site=owner@example.com")
    vi.stubEnv(
      "GITLAB_HOSTS",
      JSON.stringify([{ host: "https://gitlab.com", token: "service-token" }]),
    )
    mocks.verify.mockResolvedValue(claims())
    mocks.resolveProject.mockResolvedValue(project)
    mocks.getProjectByToken.mockResolvedValue(project)
    mocks.showProject.mockResolvedValue({
      path_with_namespace: "example/site",
      default_branch: "main",
    })
    mocks.createScreenshotTest.mockResolvedValue({ id: 23 })
  })
  afterEach(() => vi.unstubAllEnvs())

  it("rejects invalid JWTs before resolving projects or uploading", async () => {
    mocks.verify.mockRejectedValueOnce(new Error("bad signature"))
    const res = await upload()
    expect(res.status).toHaveBeenCalledWith(401)
    expect(res.json).toHaveBeenCalledWith({ error: "Invalid GitLab CI ID token" })
    expect(mocks.verify).toHaveBeenCalledWith("signed-token", "https://vizdiff.example.com")
    expect(mocks.resolveProject).not.toHaveBeenCalled()
    expect(mocks.database).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it.each(["Basic secret", "bearer signed-token", "Bearer"])(
    "rejects malformed authorization %s before verifying or uploading",
    async (authorization) => {
      const res = await upload({ headers: { authorization } })
      expect(res.status).toHaveBeenCalledWith(401)
      expect(mocks.verify).not.toHaveBeenCalled()
      expect(mocks.getProjectByToken).not.toHaveBeenCalled()
      expectNoUpload()
    },
  )

  it("rejects mixed static and bearer credentials", async () => {
    const res = await upload({ query: { token: "static-token" } })
    expect(res.status).toHaveBeenCalledWith(401)
    expect(mocks.verify).not.toHaveBeenCalled()
    expect(mocks.getProjectByToken).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it("resolves the signed repository identity and requested monorepo key", async () => {
    const res = await upload({ query: { key: "docs" } })
    expect(mocks.resolveProject).toHaveBeenCalledWith(
      mocks.db,
      42,
      "example/site",
      "docs",
      new Map([["example/site", "owner@example.com"]]),
    )
    expect(mocks.getProjectByToken).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      uploadId: expect.any(String),
      testId: 23,
    })
    expect(mocks.s3Upload).toHaveBeenCalledOnce()
    expect(mocks.editStatus).toHaveBeenCalledWith(42, sha, "pending", expect.any(Object))
    expect(mocks.showCommit).not.toHaveBeenCalled()
  })

  it("rejects unprotected baseline uploads before database creation", async () => {
    const res = await upload({ headers: { "x-vizdiff-pr-number": "" } })
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith({
      error: "Baseline uploads require a protected branch pipeline",
    })
    expect(mocks.database).not.toHaveBeenCalled()
    expect(mocks.resolveProject).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it("records MR uploads as ineligible for baseline promotion", async () => {
    await upload()
    expect(mocks.createScreenshotTest).toHaveBeenCalledWith(
      expect.objectContaining({ baselineEligible: false, prNumber: 19 }),
    )
    expect(mocks.save).toHaveBeenCalledTimes(2)
  })

  it.each(["merge_request_event", "parent_pipeline"])(
    "sends the verified status SHA for %s to editStatus and the worker without changing build identity",
    async (pipeline_source) => {
      mocks.verify.mockResolvedValueOnce(claims({ pipeline_source }))
      const statusSha = "c".repeat(40)
      mocks.showCommit.mockResolvedValueOnce({ id: sha, parent_ids: [baseSha, statusSha] })
      mocks.showPipeline.mockResolvedValueOnce({ sha, ref: "refs/merge-requests/19/merge" })

      const res = await upload({ headers: { "x-vizdiff-status-commit-sha": statusSha } })

      expect(res.status).not.toHaveBeenCalled()
      expect(mocks.editStatus).toHaveBeenCalledWith(
        42,
        statusSha,
        "pending",
        expect.objectContaining({ name: "vizdiff/visual-tests/ui" }),
      )
      expect(mocks.createScreenshotTest).toHaveBeenCalledWith(
        expect.objectContaining({
          commitSha: sha,
          baseCommitSha: baseSha,
          gitlabStatusCommitSha: statusSha,
        }),
      )
      expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({
          taskType: "ingest_storybook",
          data: expect.objectContaining({
            gitlabCheckData: {
              projectId: 42,
              commitSha: statusSha,
              gitlabHost: "https://gitlab.com",
            },
          }),
        }),
      )
    },
  )

  describe("merge-train status overrides", () => {
    const head = "c".repeat(40)
    const otherHead = "d".repeat(40)
    const trainRef = "refs/merge-requests/19/train"
    const mr = { state: "opened", target_project_id: 42, sha: head }

    beforeEach(() => {
      mocks.showPipeline.mockResolvedValue({ sha, ref: trainRef })
      mocks.showMergeRequest.mockReset().mockResolvedValue(mr)
    })

    it.each([
      ["squashed", "e".repeat(40), "merge_request_event"],
      ["non-squashed child", head, "parent_pipeline"],
    ])(
      "posts status to the source head for a %s train",
      async (_kind, secondParent, pipeline_source) => {
        mocks.verify.mockResolvedValueOnce(claims({ pipeline_source }))
        mocks.showCommit.mockResolvedValue({ id: sha, parent_ids: [baseSha, secondParent] })

        const res = await upload({ headers: { "x-vizdiff-status-commit-sha": head } })

        expect(res.status).not.toHaveBeenCalled()
        expect(mocks.showPipeline).toHaveBeenCalledExactlyOnceWith(42, 91)
        expect(mocks.showMergeRequest).toHaveBeenCalledExactlyOnceWith(42, 19)
        expect(mocks.showCommit).not.toHaveBeenCalled()
        expect(mocks.editStatus).toHaveBeenCalledExactlyOnceWith(
          42,
          head,
          "pending",
          expect.any(Object),
        )
        expect(mocks.createScreenshotTest).toHaveBeenCalledWith(
          expect.objectContaining({
            commitSha: sha,
            baseCommitSha: baseSha,
            gitlabStatusCommitSha: head,
          }),
        )
      },
    )

    it.each([
      ["stale head", head, { ...mr, sha: otherHead }],
      ["another MR's SHA", otherHead, mr],
      ["closed MR", head, { ...mr, state: "closed" }],
      ["another target project", head, { ...mr, target_project_id: 43 }],
    ])("rejects a train override for %s", async (_reason, statusSha, mergeRequest) => {
      mocks.showMergeRequest.mockResolvedValueOnce(mergeRequest)
      const res = await upload({ headers: { "x-vizdiff-status-commit-sha": statusSha } })
      expect(res.status).toHaveBeenCalledWith(403)
      expect(mocks.showMergeRequest).toHaveBeenCalledExactlyOnceWith(42, 19)
      expect(mocks.editStatus).not.toHaveBeenCalled()
      expectNoUpload()
    })

    it.each([
      ["refs/merge-requests/21/train", sha],
      [trainRef, otherHead],
    ])(
      "rejects mismatched train ref %s or pipeline SHA %s before querying the MR",
      async (ref, pipelineSha) => {
        mocks.showPipeline.mockResolvedValueOnce({ ref, sha: pipelineSha })
        const res = await upload({ headers: { "x-vizdiff-status-commit-sha": head } })
        expect(res.status).toHaveBeenCalledWith(403)
        expect(mocks.showMergeRequest).not.toHaveBeenCalled()
        expectNoUpload()
      },
    )

    it.each([403, 503])("fails closed with 403 when the MR lookup returns %i", async (status) => {
      mocks.showMergeRequest.mockRejectedValueOnce(
        new Error("GitLab API error", { cause: { response: { status } } }),
      )
      const res = await upload({ headers: { "x-vizdiff-status-commit-sha": head } })
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: "Could not verify merge train source HEAD with the GitLab service token",
      })
      expect(mocks.editStatus).not.toHaveBeenCalled()
      expectNoUpload()
    })
  })

  it("rejects a child pipeline with a branch ref even when the commit has the requested parent", async () => {
    const statusSha = "c".repeat(40)
    mocks.verify.mockResolvedValueOnce(claims({ pipeline_source: "parent_pipeline" }))
    mocks.showCommit.mockResolvedValueOnce({ id: sha, parent_ids: [baseSha, statusSha] })
    mocks.showPipeline.mockResolvedValueOnce({ sha, ref: "feature" })

    const res = await upload({ headers: { "x-vizdiff-status-commit-sha": statusSha } })

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith({
      error: "Signed GitLab pipeline is not the merge request's merged result",
    })
    expect(mocks.showPipeline).toHaveBeenCalledExactlyOnceWith(42, 91)
    expect(mocks.editStatus).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it("rejects the first parent as a child pipeline's status commit", async () => {
    mocks.verify.mockResolvedValueOnce(claims({ pipeline_source: "parent_pipeline" }))
    mocks.showPipeline.mockResolvedValueOnce({ sha, ref: "refs/merge-requests/19/merge" })
    mocks.showCommit.mockResolvedValueOnce({ id: sha, parent_ids: [baseSha, "c".repeat(40)] })

    const res = await upload({ headers: { "x-vizdiff-status-commit-sha": baseSha } })

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith({
      error: "Status commit must be a non-first parent of the signed GitLab commit",
    })
    expect(mocks.showPipeline).toHaveBeenCalledExactlyOnceWith(42, 91)
    expect(mocks.editStatus).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it.each(["push", "schedule", "web"])(
    "rejects a status override from %s",
    async (pipeline_source) => {
      mocks.verify.mockResolvedValueOnce(claims({ pipeline_source }))

      const res = await upload({ headers: { "x-vizdiff-status-commit-sha": "c".repeat(40) } })

      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: "A status commit override requires a GitLab merge request pipeline",
      })
      expect(mocks.showCommit).not.toHaveBeenCalled()
      expect(mocks.editStatus).not.toHaveBeenCalled()
      expectNoUpload()
    },
  )

  it("rejects a status override for an unlisted repository before using GitLab credentials", async () => {
    mocks.verify.mockResolvedValueOnce(claims({ project_path: "other/site" }))
    const res = await upload({ headers: { "x-vizdiff-status-commit-sha": "c".repeat(40) } })

    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith({
      error: "Repository is not configured in GITLAB_OIDC_AUTO_CREATE",
    })
    expect(mocks.showCommit).not.toHaveBeenCalled()
    expect(mocks.resolveProject).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it("rejects a status override supplied with a static upload token", async () => {
    const res = await upload({
      headers: { authorization: "", "x-vizdiff-status-commit-sha": sha },
      query: { token: "static-token" },
    })
    expect(res.status).toHaveBeenCalledWith(403)
    expect(mocks.editStatus).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it.each([
    ["main", undefined, false],
    ["trunk", undefined, false],
    ["main", "false", true],
  ])("stores the %s baseline with skip configured as %s", async (branch, setting, postsStatus) => {
    vi.stubEnv("VCS_STATUS_SKIP_DEFAULT_BRANCH", setting)
    mocks.showProject.mockResolvedValue({ default_branch: branch })
    mocks.verify.mockResolvedValueOnce(
      claims({ ref: branch, ref_protected: "true", pipeline_source: "push" }),
    )
    const res = await upload({
      headers: {
        "x-vizdiff-branch": branch,
        "x-vizdiff-pr-number": "",
        "x-vizdiff-base-branch": "",
        "x-vizdiff-base-commit-sha": "",
      },
    })
    expect(res.status).not.toHaveBeenCalled()
    expect(mocks.createScreenshotTest).toHaveBeenCalledWith(
      expect.objectContaining({ baselineEligible: true, branch }),
    )
    if (postsStatus) {
      expect(mocks.editStatus).toHaveBeenCalledExactlyOnceWith(
        42,
        sha,
        "pending",
        expect.any(Object),
      )
      expect(mocks.showProject).not.toHaveBeenCalled()
    } else {
      expect(mocks.editStatus).not.toHaveBeenCalled()
      expect(mocks.save).toHaveBeenCalledWith(
        expect.objectContaining({
          taskType: "ingest_storybook",
          data: expect.objectContaining({ gitlabCheckData: undefined }),
        }),
      )
    }
  })

  it.each([
    "https://gitlab.com/example/site.git",
    "git@gitlab.com:example/site.git",
    "https://gitlab.com/old-group/old-name",
  ])(
    "denies static credentials using canonical GitLab identity despite stored URL %s",
    async (repoUrl) => {
      mocks.getProjectByToken.mockResolvedValueOnce({ ...project, repoUrl })
      const res = await upload({ headers: { authorization: "" }, query: { token: "static-token" } })
      expect(mocks.showProject).toHaveBeenCalledWith(42)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(mocks.database).not.toHaveBeenCalled()
      expectNoUpload()
    },
  )

  it("applies the configured gitlab.com host policy to legacy projects with no host", async () => {
    mocks.getProjectByToken.mockResolvedValueOnce({ ...project, gitlabHost: null })
    const res = await upload({ headers: { authorization: "" }, query: { token: "static-token" } })
    expect(mocks.showProject).toHaveBeenCalledWith(42)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(mocks.database).not.toHaveBeenCalled()
    expectNoUpload()
  })

  it.each([{}, { path_with_namespace: null }, { path_with_namespace: 42 }])(
    "fails closed with 503 for malformed canonical repository identity %j",
    async (canonical) => {
      mocks.showProject.mockResolvedValueOnce(canonical)
      const res = await upload({ headers: { authorization: "" }, query: { token: "static-token" } })
      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith({ error: "Cannot verify repository upload policy" })
      expect(mocks.database).not.toHaveBeenCalled()
      expectNoUpload()
    },
  )

  it("preserves static uploads for repositories outside the OIDC allowlist", async () => {
    mocks.showProject.mockResolvedValueOnce({ path_with_namespace: "other/site" })
    const res = await upload({ headers: { authorization: "" }, query: { token: "static-token" } })
    expect(mocks.getProjectByToken).toHaveBeenCalledWith("static-token")
    expect(mocks.verify).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
    expect(mocks.s3Upload).toHaveBeenCalledOnce()
  })

  it("fails closed with 503 when canonical repository lookup fails", async () => {
    mocks.showProject.mockRejectedValueOnce(new Error("GitLab unavailable"))
    const res = await upload({ headers: { authorization: "" }, query: { token: "static-token" } })
    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({ error: "Cannot verify repository upload policy" })
    expect(mocks.database).not.toHaveBeenCalled()
    expectNoUpload()
  })
})
