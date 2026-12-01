import { generateKeyPair, SignJWT } from "jose"
import { describe, it, expect, vi } from "vitest"

import { verifyGitLabIdToken, authorizeGitLabUpload, parseAutoCreate } from "./gitlabOidc"

const { showCommit, getGitLabClient } = vi.hoisted(() => {
  const showCommit = vi.fn()
  return { showCommit, getGitLabClient: vi.fn(() => ({ Commits: { show: showCommit } })) }
})
vi.mock("./gitlab", () => ({ getGitLabClient }))

const sha = "a".repeat(40)
const claims = {
  project_id: "42",
  project_path: "example/website",
  ref: "feature",
  ref_type: "branch",
  sha,
  ref_protected: "false",
  pipeline_source: "merge_request_event",
}
const upload = {
  commitSha: sha,
  branch: "feature",
  prNumber: 7,
  baseCommitSha: "b".repeat(40),
  baseBranch: "main",
}

describe("GitLab upload trust", () => {
  it("validates RSA signatures, issuer, audience, and required expiration", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256")
    const sign = (
      aud = "https://vizdiff.example.com",
      iss = "https://gitlab.com",
      exp: number | undefined = Math.floor(Date.now() / 1000) + 60,
    ) => {
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt()
      return jwt.setExpirationTime(exp).sign(privateKey)
    }
    expect(
      (await verifyGitLabIdToken(await sign(), "https://vizdiff.example.com", publicKey))
        .project_id,
    ).toBe("42")
    await expect(
      verifyGitLabIdToken(await sign("elsewhere"), "https://vizdiff.example.com", publicKey),
    ).rejects.toThrow()
    await expect(
      verifyGitLabIdToken(
        await sign(undefined, "https://evil.example"),
        "https://vizdiff.example.com",
        publicKey,
      ),
    ).rejects.toThrow()
    await expect(
      verifyGitLabIdToken(
        await sign(undefined, undefined, 1),
        "https://vizdiff.example.com",
        publicKey,
      ),
    ).rejects.toThrow()
    const unsignedExpiry = await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer("https://gitlab.com")
      .setAudience("https://vizdiff.example.com")
      .setIssuedAt()
      .sign(privateKey)
    await expect(
      verifyGitLabIdToken(unsignedExpiry, "https://vizdiff.example.com", publicKey),
    ).rejects.toThrow()
    const other = await generateKeyPair("RS256")
    await expect(
      verifyGitLabIdToken(await sign(), "https://vizdiff.example.com", other.publicKey),
    ).rejects.toThrow()
  })
  it("rejects missing, malformed, and attacker-controlled claims and algorithms", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256")
    const verify = async (payload: Record<string, unknown>, algorithm = "RS256") => {
      const token = await new SignJWT(payload)
        .setProtectedHeader({ alg: algorithm })
        .setIssuer("https://gitlab.com")
        .setAudience("https://vizdiff.example.com")
        .setIssuedAt()
        .setExpirationTime("1m")
        .sign(privateKey)
      return await verifyGitLabIdToken(token, "https://vizdiff.example.com", publicKey)
    }
    for (const key of Object.keys(claims)) {
      const copy: Record<string, unknown> = { ...claims }
      delete copy[key]
      await expect(verify(copy)).rejects.toThrow()
    }
    for (const patch of [
      { project_id: ["42"] },
      { project_id: "0" },
      { project_path: "../site" },
      { sha: "x" },
      { ref_protected: "yes" },
    ]) {
      await expect(verify({ ...claims, ...patch })).rejects.toThrow()
    }
    const hs = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("https://gitlab.com")
      .setAudience("https://vizdiff.example.com")
      .setIssuedAt()
      .setExpirationTime("1m")
      .sign(new TextEncoder().encode("a".repeat(32)))
    await expect(
      verifyGitLabIdToken(hs, "https://vizdiff.example.com", publicKey),
    ).rejects.toThrow()
  })
  it("uses the signed commit without an override or lookup", async () => {
    await expect(authorizeGitLabUpload(claims, upload)).resolves.toBe(sha)
    expect(showCommit).not.toHaveBeenCalled()
  })

  it("binds uploads to signed refs and commits and requires MR metadata", async () => {
    for (const forged of [
      { branch: "main" },
      { commitSha: "c".repeat(40) },
      { prNumber: undefined },
      { baseCommitSha: undefined },
    ]) {
      await expect(authorizeGitLabUpload(claims, { ...upload, ...forged })).rejects.toThrow()
    }
  })

  it("only allows protected branch pipelines to upload baselines", async () => {
    const baseline = { commitSha: sha, branch: "main" }
    const push = { ...claims, ref: "main", pipeline_source: "push" }
    for (const ref_protected of [true, "true"]) {
      await expect(authorizeGitLabUpload({ ...push, ref_protected }, baseline)).resolves.toBe(sha)
    }
    for (const ref_protected of [false, "false", "yes", undefined]) {
      await expect(authorizeGitLabUpload({ ...push, ref_protected }, baseline)).rejects.toThrow()
    }
    await expect(
      authorizeGitLabUpload({ ...claims, ref: "main", ref_protected: true }, baseline),
    ).rejects.toThrow()
    await expect(
      authorizeGitLabUpload({ ...claims, ref_type: "tag", ref_protected: true }, upload),
    ).rejects.toThrow()
  })

  describe("status commit override", () => {
    const target = "c".repeat(40)
    const source = "d".repeat(40)

    function mockCommits(mergeRefSha = sha) {
      showCommit.mockReset()
      showCommit.mockResolvedValueOnce({ id: sha, parent_ids: [target, source] })
      showCommit.mockResolvedValueOnce({ id: mergeRefSha })
    }

    it("accepts the source parent of the verified merged-results commit", async () => {
      mockCommits()
      await expect(
        authorizeGitLabUpload(claims, { ...upload, statusCommitSha: source }),
      ).resolves.toBe(source)
      expect(getGitLabClient).toHaveBeenCalledWith("https://gitlab.com")
      expect(showCommit.mock.calls).toEqual([
        [42, sha],
        [42, "refs/merge-requests/7/merge"],
      ])
    })

    it.each([target, "e".repeat(40), ""])(
      "rejects invalid status SHA %j",
      async (statusCommitSha) => {
        mockCommits()
        await expect(
          authorizeGitLabUpload(claims, { ...upload, statusCommitSha }),
        ).rejects.toMatchObject({ status: 403 })
      },
    )

    it("does not treat the parents of an ordinary detached MR commit as source heads", async () => {
      mockCommits("e".repeat(40))
      await expect(
        authorizeGitLabUpload(claims, { ...upload, statusCommitSha: source }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it("rejects a detached MR with no merge ref", async () => {
      showCommit.mockReset()
      showCommit.mockResolvedValueOnce({ id: sha, parent_ids: [target, source] })
      showCommit.mockRejectedValueOnce(
        new Error("Not found", { cause: { response: { status: 404 } } }),
      )
      await expect(
        authorizeGitLabUpload(claims, { ...upload, statusCommitSha: source }),
      ).rejects.toMatchObject({ status: 403 })
    })

    it("accepts the signed commit for an MR without a lookup", async () => {
      showCommit.mockReset()
      await expect(
        authorizeGitLabUpload(claims, { ...upload, statusCommitSha: sha }),
      ).resolves.toBe(sha)
      expect(showCommit).not.toHaveBeenCalled()
    })

    it("rejects an override outside an MR or with an unsigned upload SHA", async () => {
      showCommit.mockReset()
      await expect(
        authorizeGitLabUpload(
          { ...claims, pipeline_source: "push" },
          { ...upload, statusCommitSha: sha },
        ),
      ).rejects.toMatchObject({ status: 403 })
      await expect(
        authorizeGitLabUpload(claims, { ...upload, commitSha: source, statusCommitSha: source }),
      ).rejects.toMatchObject({ status: 403 })
      expect(showCommit).not.toHaveBeenCalled()
    })

    it("fails closed when GitLab cannot verify the commit", async () => {
      showCommit.mockReset().mockRejectedValueOnce(new Error("GitLab unreachable"))
      await expect(
        authorizeGitLabUpload(claims, { ...upload, statusCommitSha: source }),
      ).rejects.toMatchObject({ status: 502 })
    })
  })
  it("parses exact per-repository owner mappings and refuses ambiguous configuration", () => {
    expect(parseAutoCreate("example/website=owner@example.com").get("example/website")).toBe(
      "owner@example.com",
    )
    for (const value of [
      "example/website",
      "example/website=",
      "example/website=a@example.com,example/website=b@example.com",
      "*=a@example.com",
    ]) {
      expect(() => parseAutoCreate(value)).toThrow("GITLAB_OIDC_AUTO_CREATE")
    }
  })
})
