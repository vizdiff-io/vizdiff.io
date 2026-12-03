import { createRemoteJWKSet, jwtVerify } from "jose"
import type { JWTVerifyGetKey, JWTPayload } from "jose"

import { getGitLabClient } from "./gitlab"

const GITLAB_ISSUER = "https://gitlab.com"

const keys = createRemoteJWKSet(new URL("/oauth/discovery/keys", GITLAB_ISSUER), {
  timeoutDuration: 5000,
})
const SETTING = "GITLAB_OIDC_AUTO_CREATE"
export class UploadAuthError extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message)
  }
}
export function parseAutoCreate(value: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const entry of value
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)) {
    const [repo, email, extra] = entry.split("=")
    if (
      !repo ||
      !/^[\w][\w.-]*(?:\/[\w][\w.-]*)+$/.test(repo) ||
      !email ||
      !/^[^\s@]+@[^\s@]+$/.test(email) ||
      extra != undefined ||
      result.has(repo)
    ) {
      throw new UploadAuthError(`Invalid ${SETTING}: expected unique repository=owner-email pairs`)
    }
    result.set(repo, email)
  }
  return result
}
export async function verifyGitLabIdToken(
  token: string,
  audience: string,
  key: JWTVerifyGetKey | CryptoKey = keys,
): Promise<JWTPayload> {
  const options = {
    issuer: GITLAB_ISSUER,
    audience,
    algorithms: ["RS256"],
    requiredClaims: [
      "exp",
      "iat",
      "project_id",
      "project_path",
      "sha",
      "ref",
      "ref_type",
      "ref_protected",
      "pipeline_source",
    ],
  }
  // Overloads distinguish a JWKS resolver from a concrete key.
  const result =
    typeof key === "function"
      ? await jwtVerify(token, key, options)
      : await jwtVerify(token, key, options)
  const c = result.payload
  if (
    (typeof c.project_id !== "string" && typeof c.project_id !== "number") ||
    !/^\d+$/.test(String(c.project_id)) ||
    !Number.isSafeInteger(Number(c.project_id)) ||
    Number(c.project_id) < 1 ||
    typeof c.project_path !== "string" ||
    !/^[\w][\w.-]*(?:\/[\w][\w.-]*)+$/.test(c.project_path) ||
    typeof c.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(c.sha) ||
    typeof c.pipeline_source !== "string" ||
    typeof c.iat !== "number" ||
    c.iat > Math.floor(Date.now() / 1000) ||
    typeof c.ref !== "string" ||
    !c.ref ||
    (c.ref_protected !== true &&
      c.ref_protected !== false &&
      c.ref_protected !== "true" &&
      c.ref_protected !== "false")
  ) {
    throw new UploadAuthError("Invalid GitLab CI claims", 401)
  }
  return c
}
export type UploadIdentity = {
  commitSha: string
  statusCommitSha?: string
  branch: string
  prNumber?: number
  baseCommitSha?: string
  baseBranch?: string
}
export async function authorizeGitLabUpload(
  c: JWTPayload,
  upload: UploadIdentity,
): Promise<string> {
  if (c.ref_type !== "branch" || c.sha !== upload.commitSha || c.ref !== upload.branch) {
    throw new UploadAuthError("Upload branch and commit must match GitLab CI token")
  }
  const baseline =
    !upload.prNumber ||
    !upload.baseCommitSha ||
    !upload.baseBranch ||
    upload.branch === upload.baseBranch
  if (baseline && !isProtectedBranchUpload(c)) {
    throw new UploadAuthError("Baseline uploads require a protected branch pipeline")
  }

  const { commitSha, statusCommitSha, prNumber } = upload
  if (statusCommitSha == undefined) {
    return commitSha
  }
  if (c.pipeline_source !== "merge_request_event" && c.pipeline_source !== "parent_pipeline") {
    throw new UploadAuthError("A status commit override requires a GitLab merge request pipeline")
  }
  if (!/^[a-f0-9]{40}$/.test(statusCommitSha)) {
    throw new UploadAuthError("Invalid x-vizdiff-status-commit-sha")
  }
  if (statusCommitSha === commitSha) {
    return commitSha
  }

  const pipelineId = Number(c.pipeline_id)
  if (
    (typeof c.pipeline_id !== "string" && typeof c.pipeline_id !== "number") ||
    !/^\d+$/.test(String(c.pipeline_id)) ||
    !Number.isSafeInteger(pipelineId) ||
    pipelineId < 1
  ) {
    throw new UploadAuthError("A status commit override requires a signed GitLab pipeline ID")
  }

  const projectId = Number(c.project_id)
  let client
  let pipeline
  try {
    client = getGitLabClient(GITLAB_ISSUER)
    pipeline = await client.Pipelines.show(projectId, pipelineId)
  } catch (error) {
    const cause = (error as { cause?: { response?: { status?: number } } } | null)?.cause
    if (cause?.response?.status === 404) {
      throw new UploadAuthError("Signed GitLab pipeline was not found in the upload project")
    }
    throw new UploadAuthError("Could not verify the GitLab merged-results pipeline", 502)
  }
  // The signed pipeline binds this upload to the exact MR and synthetic commit.
  if (pipeline.sha !== commitSha) {
    throw new UploadAuthError("Signed GitLab pipeline is not the merge request's merged result")
  }
  if (prNumber != undefined && pipeline.ref === `refs/merge-requests/${prNumber}/train`) {
    // A squashed train can have a synthetic second parent instead of the MR source HEAD.
    let isCurrentHead
    try {
      const mr = await client.MergeRequests.show(projectId, prNumber)
      isCurrentHead =
        mr.state === "opened" && mr.target_project_id === projectId && mr.sha === statusCommitSha
    } catch {
      throw new UploadAuthError(
        "Could not verify merge train source HEAD with the GitLab service token",
      )
    }
    if (!isCurrentHead) {
      throw new UploadAuthError(
        "Merge train status commit must be the current source HEAD of an open merge request in the signed project",
      )
    }
    return statusCommitSha
  }
  if (pipeline.ref !== `refs/merge-requests/${prNumber}/merge`) {
    throw new UploadAuthError("Signed GitLab pipeline is not the merge request's merged result")
  }

  let commit
  try {
    commit = await client.Commits.show(projectId, commitSha)
  } catch {
    throw new UploadAuthError("Could not verify status commit against GitLab", 502)
  }
  if (commit.id !== commitSha || !Array.isArray(commit.parent_ids)) {
    throw new UploadAuthError("Invalid commit response from GitLab", 502)
  }
  if (
    commit.parent_ids[0] === statusCommitSha ||
    !commit.parent_ids.slice(1).includes(statusCommitSha)
  ) {
    throw new UploadAuthError(
      "Status commit must be a non-first parent of the signed GitLab commit",
    )
  }
  return statusCommitSha
}

export function isProtectedBranchUpload(c: JWTPayload): boolean {
  return (
    c.ref_type === "branch" &&
    (c.ref_protected === true || c.ref_protected === "true") &&
    c.pipeline_source !== "merge_request_event" &&
    c.pipeline_source !== "external_pull_request_event"
  )
}
