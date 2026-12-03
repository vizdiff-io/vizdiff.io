# GitLab CI Integration Guide

This guide explains how to integrate VizDiff with GitLab CI for automated visual regression testing of your Storybook components.

## Overview

VizDiff captures screenshots of your Storybook components on every commit and merge request, comparing them against baseline images to detect visual changes. When integrated with GitLab CI:

- Screenshots are captured automatically on each pipeline run
- Visual diffs are reported as commit statuses on GitLab
- Merge requests show VizDiff status before merging

## Prerequisites

- A self-hosted VizDiff instance (see [self-contained-install.md](self-contained-install.md))
- GitLab project with Storybook configured
- GitLab CI/CD enabled for your project

VizDiff's GitLab integration has two independent pieces:

- **User login** is handled by the instance's pluggable auth provider (`AUTH_PROVIDER` — usually
  `oidc` against your organization's IdP, or `dev` for non-production trials). It does not use
  GitLab OAuth.
- **GitLab API access** (listing groups/projects, posting commit statuses) uses a per-host
  **service token** configured by the operator via `GITLAB_HOSTS` — never individual users'
  tokens.

## Step 1: Create a GitLab Service Token

VizDiff calls the GitLab API with one configured service token per GitLab host.

1. Create a personal, group, or project access token on your GitLab host
   (e.g. **Group > Settings > Access tokens**)
2. Give it the `api` scope and the **Developer** role or higher (required to post commit
   statuses and read projects)
3. Copy the token (`glpat-...`) — it goes into the VizDiff environment in Step 2

## Step 2: Configure VizDiff Environment

Add the token to `GITLAB_HOSTS` (a JSON array of per-host configs) in your VizDiff instance's
environment:

```bash
# One entry per GitLab host (gitlab.com and/or on-prem instances)
GITLAB_HOSTS=[{"host":"https://gitlab.com","token":"glpat-...","rejectUnauthorized":true}]

# Optional: global webhook secret (a per-host "webhookSecret" in GITLAB_HOSTS takes precedence)
GITLAB_WEBHOOK_SECRET=generate_a_random_secret
```

For a self-hosted GitLab with self-signed certificates, set `"rejectUnauthorized": false` on that
host's entry. See [CONFIGURATION.md](CONFIGURATION.md#gitlab-service-tokens-gitlab_hosts) for the
full semantics (multi-host setups, per-host webhook secrets, and the single-host
`GITLAB_HOST`/`GITLAB_TOKEN` fallback).

After updating environment variables, restart your VizDiff services.

## Upload with GitLab CI ID tokens (gitlab.com)

Operators can replace per-project upload secrets with short-lived GitLab CI ID tokens. Set:

```sh
GITLAB_OIDC_AUTO_CREATE=example/website=owner@example.com,example/components=other@example.com
```

Each repository path must match exactly. Owners must be existing VizDiff users. A new key inherits
its oldest sibling project's owner (creation time, then ID); the repository's first project uses
its configured email. Missing mappings or unknown first-project owners return HTTP 403 naming
`GITLAB_OIDC_AUTO_CREATE`. Configured repositories reject static project tokens.

Helm exposes this as `gitlab.oidcAutoCreate`. Keep `APP_URL` identical to the token audience,
including any path or trailing slash. JWKS verification requires outbound HTTPS to gitlab.com.
Roll out the new API (which runs the `baseline_eligible` migration) and replace all old workers
before enabling CI ID-token uploads. Old workers do not enforce baseline provenance.

The GitLab service token is still needed for commit statuses and other GitLab API operations.

Request an ID token in the upload job:

```yaml
id_tokens:
  VIZDIFF_ID_TOKEN:
    aud: https://vizdiff.example.com
```

Upload the gzipped Storybook using `Authorization: Bearer $VIZDIFF_ID_TOKEN` to
`POST /api/upload/storybook?key=components`. Send the existing `x-vizdiff-commit-sha` and
`x-vizdiff-branch` headers, matching GitLab's signed `sha` and `ref` claims. MR uploads also send
`x-vizdiff-pr-number`, `x-vizdiff-base-commit-sha` and `x-vizdiff-base-branch`. The project is resolved
from the signed `project_id`, fixed gitlab.com host, and query `key`; new keys are created on first
upload. No per-key CI upload secret is needed. Existing CLI releases using only project tokens
cannot use this flow; use an HTTP uploader with the bearer header.

OIDC uploads record protected-ref provenance. Unprotected/MR uploads cannot supply baselines,
even when they share a commit SHA with a protected branch. Pre-existing builds retain legacy
baseline eligibility; re-upload trusted baselines when enabling this policy.

Baseline uploads require `ref_type=branch`, `ref_protected=true`, and a non-MR pipeline. Protect
your default branch in GitLab. Tags are refused. Unprotected uploads require MR and base metadata.
Do not relabel a merged-result pipeline's synthetic commit as the source commit: the uploaded SHA
must match the signed token. Tokens from other issuers, forks outside the allow-list, expired
tokens and mismatched audiences are rejected. Never print the ID token or put it in a URL.

### Post merged-results status to the source commit

For GitLab merged-results and merge-train pipelines, optionally send
`x-vizdiff-status-commit-sha: $CI_MERGE_REQUEST_SOURCE_BRANCH_SHA` when the variable is non-empty.
Keep `x-vizdiff-commit-sha` set to `CI_COMMIT_SHA`. This changes where GitLab receives the VizDiff
status while preserving the uploaded build commit and its baseline. Without the header, the
status still goes to the upload commit.

In a GitLab CI upload job, build the optional curl arguments before the upload:

```yaml
script:
  - |
    set --
    event_type=${CI_MERGE_REQUEST_EVENT_TYPE:-}
    if { [ "$event_type" = merged_result ] || [ "$event_type" = merge_train ]; } &&
       [ -n "${CI_MERGE_REQUEST_SOURCE_BRANCH_SHA:-}" ]; then
      set -- --header "x-vizdiff-status-commit-sha: $CI_MERGE_REQUEST_SOURCE_BRANCH_SHA"
    fi
    curl --fail-with-body "$@" \
      --header "Authorization: Bearer $VIZDIFF_ID_TOKEN" \
      --header "x-vizdiff-commit-sha: $CI_COMMIT_SHA" \
      --header "x-vizdiff-branch: $CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" \
      --header "x-vizdiff-pr-number: $CI_MERGE_REQUEST_IID" \
      --header "x-vizdiff-base-commit-sha: $CI_MERGE_REQUEST_DIFF_BASE_SHA" \
      --header "x-vizdiff-base-branch: $CI_MERGE_REQUEST_TARGET_BRANCH_NAME" \
      --data-binary @storybook.tar.gz \
      "$VIZDIFF_API_URL/api/upload/storybook?key=components"
```

The override supports merged-results and merge-train pipelines, including their child pipelines,
in the same project as the MR source branch. For cross-project MRs, omit the header. VizDiff
verifies the signed pipeline ID, commit, and MR ref with its GitLab service token. For merged
results, the requested commit must be a parent other than the first parent. For a merge train,
it must be the current source head of an open MR in the signed project, even when GitLab
squashes the source commits. Train statuses then land on the source commit and no longer gate
the train. A status SHA equal to the signed commit needs no lookup because it does not redirect
the status.

## Step 3: Sign In and Create a Project

1. Visit your VizDiff instance and click **Sign in** (you'll authenticate with the identity
   provider configured for the instance)
2. Navigate to **Projects** and click **New Project**
3. Select your GitLab group and project from the list (VizDiff lists what the configured service
   token can see)
4. Copy the **Project Token** from the project settings (you'll need this for CI)

### Monorepos: multiple Storybooks per repository

A single GitLab repository can host **multiple** VizDiff projects — one per Storybook (e.g.
several frontends plus a shared component library). To add another project for the same repo,
fill in the **Project key** field (or pass `key` to `POST /api/projects`) with a unique slug per
Storybook, e.g. `web`, `admin`, `ui-lib`:

- Each project gets its own upload token; give each package's CI job its own
  `VIZDIFF_PROJECT_TOKEN` and scope the job with `rules:changes` so it only runs when that
  package changes.
- Each project reports an independent commit status: the default (no-key) project uses
  `vizdiff/visual-tests`, keyed projects use `vizdiff/visual-tests/<key>` — so one MR shows a
  per-Storybook pass/fail breakdown.
- Webhooks need no extra configuration: events fan out to every VizDiff project registered for
  the repository.

## Step 4: Configure GitLab CI

Add the following `.gitlab-ci.yml` to your repository:

```yaml
# .gitlab-ci.yml - VizDiff Visual Testing Integration

stages:
  - build
  - test

variables:
  # These are configured in GitLab CI/CD Settings > Variables
  # VIZDIFF_API_URL: https://your-vizdiff-instance.com/api   (include the /api suffix)
  # VIZDIFF_PROJECT_TOKEN: your-project-token

# Build Storybook
build-storybook:
  stage: build
  image: node:20-alpine
  cache:
    key: ${CI_COMMIT_REF_SLUG}
    paths:
      - node_modules/
      - .yarn/cache/
  script:
    - npm ci --prefer-offline
    - npm run build-storybook
  artifacts:
    paths:
      - storybook-static/
    expire_in: 1 hour
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH

# Upload to VizDiff
vizdiff:
  stage: test
  image: alpine:latest
  needs: [build-storybook]
  before_script:
    - apk add --no-cache curl tar gzip
  script:
    - tar -czf storybook.tar.gz -C storybook-static .
    - |
      echo "Uploading Storybook to VizDiff..."

      RESPONSE=$(curl -s -w "\n%{http_code}" -X POST \
        "${VIZDIFF_API_URL}/upload/storybook?token=${VIZDIFF_PROJECT_TOKEN}" \
        -H "Content-Type: application/gzip" \
        -H "x-vizdiff-commit-sha: ${CI_COMMIT_SHA}" \
        -H "x-vizdiff-branch: ${CI_COMMIT_REF_NAME}" \
        ${CI_MERGE_REQUEST_IID:+-H "x-vizdiff-pr-number: ${CI_MERGE_REQUEST_IID}"} \
        ${CI_MERGE_REQUEST_DIFF_BASE_SHA:+-H "x-vizdiff-base-commit-sha: ${CI_MERGE_REQUEST_DIFF_BASE_SHA}"} \
        ${CI_MERGE_REQUEST_TARGET_BRANCH_NAME:+-H "x-vizdiff-base-branch: ${CI_MERGE_REQUEST_TARGET_BRANCH_NAME}"} \
        --data-binary @storybook.tar.gz)

      HTTP_CODE=$(echo "$RESPONSE" | tail -n1)
      BODY=$(echo "$RESPONSE" | sed '$d')

      echo "Response: $BODY"
      echo "HTTP Status: $HTTP_CODE"

      if [ "$HTTP_CODE" -ge 400 ]; then
        echo "ERROR: Upload failed with status $HTTP_CODE"
        exit 1
      fi

      echo "Upload successful! VizDiff will process screenshots and update commit status."
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
```

## Step 5: Set CI/CD Variables

In your GitLab project, go to **Settings > CI/CD > Variables** and add:

| Variable                | Value                                   | Protected | Masked |
| ----------------------- | --------------------------------------- | --------- | ------ |
| `VIZDIFF_API_URL`       | `https://your-vizdiff-instance.com/api` | Optional  | No     |
| `VIZDIFF_PROJECT_TOKEN` | Your project token from Step 3          | Yes       | Yes    |

`VIZDIFF_API_URL` must include the `/api` suffix (the [`@vizdiff/cli`](https://www.npmjs.com/package/@vizdiff/cli)
and the raw-`curl` example above both append endpoint paths like `/upload/storybook` directly to it).

## Step 6: Configure Webhook (Optional)

Webhooks enable real-time notifications when commits are pushed or merge requests are created. While not required (VizDiff can work with just CI uploads), webhooks improve the user experience.

1. Go to your GitLab project: **Settings > Webhooks**
2. Add a new webhook:
   - **URL**: `https://YOUR_VIZDIFF_DOMAIN/api/webhooks/gitlab`
   - **Secret token**: Same value as your `GITLAB_WEBHOOK_SECRET`
   - **Trigger events**: Select:
     - Push events
     - Merge request events
   - **SSL verification**: Enable (unless using self-signed certificates)
3. Click **Add webhook**

## GitLab CI Variables Reference

These GitLab CI predefined variables are used by VizDiff:

| VizDiff Header              | GitLab CI Variable                    | Description                                    |
| --------------------------- | ------------------------------------- | ---------------------------------------------- |
| `x-vizdiff-commit-sha`      | `CI_COMMIT_SHA`                       | The commit SHA being tested                    |
| `x-vizdiff-branch`          | `CI_COMMIT_REF_NAME`                  | Branch or tag name                             |
| `x-vizdiff-pr-number`       | `CI_MERGE_REQUEST_IID`                | Merge request ID (MR pipelines only)           |
| `x-vizdiff-base-commit-sha` | `CI_MERGE_REQUEST_DIFF_BASE_SHA`      | Base commit for comparison (MR pipelines only) |
| `x-vizdiff-base-branch`     | `CI_MERGE_REQUEST_TARGET_BRANCH_NAME` | Target branch (MR pipelines only)              |

## Viewing Results

After a successful upload:

1. **GitLab Commit Status**: VizDiff posts a commit status that appears:
   - On the commit page
   - In merge request widgets
   - In pipeline views

2. **VizDiff Dashboard**: View detailed results at:
   - `https://YOUR_VIZDIFF_DOMAIN/build?id=BUILD_ID`
   - Click the commit status link to go directly to the build

3. **Approval Workflow**: If visual changes are detected:
   - Review changes in the VizDiff UI
   - Approve or reject changes
   - Commit status updates automatically

### Commit status lifecycle

Each VizDiff project posts one commit status (`vizdiff/visual-tests` or
`vizdiff/visual-tests/<key>`) and moves it through these states:

| Event                              | GitLab state | Description                                    |
| ---------------------------------- | ------------ | ---------------------------------------------- |
| Upload accepted                    | `pending`    | Queued storybook upload for rendering          |
| Worker starts rendering            | `running`    | Rendering storybook components…                |
| Build finished, no visual changes  | `success`    | No visual changes detected                     |
| Build finished, unapproved changes | `failed`     | `N visual change(s) awaiting review`           |
| Build approved in VizDiff          | `success`    | `N visual change(s) approved`                  |
| Build denied in VizDiff            | `failed`     | `N visual change(s) denied`                    |
| Build could not render             | `failed`     | Failed to render storybook components          |
| Build cancelled or timed out       | `canceled`   | Storybook rendering was cancelled or timed out |

A build with unapproved changes reports `failed` so the pipeline reaches a final state instead
of staying `pending` until someone reviews it. Auto-merge and other "pipeline finished"
automation can then run. If the project requires pipelines to succeed, the MR stays blocked
until the changes are approved.

When you approve the build, VizDiff posts `success` under the same status name. GitLab replaces
the failed status with the newer one and recomputes the pipeline status, so you do not need to
retry the pipeline.

## Troubleshooting

### Upload fails with 401 Unauthorized

- Verify `VIZDIFF_PROJECT_TOKEN` is correct
- Check the token hasn't expired
- Ensure the token is properly masked in CI/CD variables

### Upload fails with 404 Not Found

- Verify `VIZDIFF_API_URL` is correct and accessible, and includes the `/api` suffix
  (e.g. `https://your-vizdiff-instance.com/api`)
- Check for typos in the URL

### No commit status appears on GitLab

- Ensure the service token configured for this host in `GITLAB_HOSTS` has the `api` scope and
  Developer role or higher on the project
- Check VizDiff logs for GitLab API errors
- Verify the service token hasn't expired or been revoked (rotate it in `GITLAB_HOSTS` if needed)

### Storybook build fails

- Ensure `npm run build-storybook` works locally
- Check that all Storybook dependencies are in `package.json`
- Verify the `storybook-static/` output directory matches your configuration

### Self-hosted GitLab connection issues

- Set `"rejectUnauthorized": false` on that host's `GITLAB_HOSTS` entry for self-signed
  certificates
- Verify network connectivity between VizDiff and your GitLab instance
- Check that the GitLab URL doesn't have a trailing slash

## Advanced Configuration

### Custom Storybook Output Directory

If your Storybook outputs to a different directory:

```yaml
script:
  - npm run build-storybook -- -o custom-output/
  - tar -czf storybook.tar.gz custom-output/
```

### Yarn/pnpm Support

For Yarn:

```yaml
script:
  - yarn install --frozen-lockfile
  - yarn build-storybook
```

For pnpm:

```yaml
script:
  - pnpm install --frozen-lockfile
  - pnpm build-storybook
```

### Monorepo Configuration

If Storybook is in a subdirectory:

```yaml
build-storybook:
  script:
    - cd packages/ui
    - npm ci
    - npm run build-storybook
  artifacts:
    paths:
      - packages/ui/storybook-static/
```

### Conditional Execution

Run VizDiff only for specific paths:

```yaml
vizdiff:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
      changes:
        - "src/components/**/*"
        - "src/stories/**/*"
        - ".storybook/**/*"
```

## Support

- Documentation: https://vizdiff.io/docs
- Issues: Contact your VizDiff administrator
