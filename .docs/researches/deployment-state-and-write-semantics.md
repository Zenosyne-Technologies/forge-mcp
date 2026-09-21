---
doc: Deployment-state reset and write-call semantics
type: research
status: active
summary: What the deployment-state reset endpoint actually does, why four of the five write endpoints are asynchronous, and why the narrower deployment-status endpoint is not worth a tool of its own.
keywords: [deployment, reset, async, 202, write-tools, processing-mode, deployment-status]
level: project
created: 2026-09-21
updated: 2026-09-21
---

# Deployment-state reset and write-call semantics

Established from Laravel's published OpenAPI document before building any write tool. **No mutating
call was made against any account**, and none was needed.

## The question

`DELETE /orgs/{org}/servers/{server}/sites/{site}/deployments/status` is summarised in the API
document as *"Update deployment state"*. A `DELETE` whose summary says "update" is ambiguous
enough that building against it would have been guesswork, and the obvious way to settle it —
calling it and watching what happens — means mutating a real site.

## What it actually does

The document's `description` field, distinct from its `summary`, settles it outright:

> **"Reset the deployment state for the site."** · Processing mode: `async`

The verb and the description agree. `"Update deployment state"` is simply a poor summary. The
request carries **no body** and returns **202**.

The lesson generalises: this API's `summary` is a label and its `description` is the contract. An
earlier reading of the same endpoint that used only `summary` produced a question that did not
need to exist.

## Four of the five write endpoints are asynchronous

The same `description` field carries a machine-readable processing mode on every operation.

| Operation | Mode | Status | Body |
|---|---|---|---|
| every read endpoint | `sync` | 200 | — |
| `deploy_site` | **async** | 202 | none |
| push-to-deploy, enable | **async** | 202 | none |
| push-to-deploy, disable | **async** | 202 | none |
| reset deployment state | **async** | 202 | none |
| reboot server | **async** | 202 | `{"action": "reboot"}` |
| update deployment script | `sync` | 200 | `{"content": string, "auto_source": boolean\|null}` |

**`202 Accepted` means accepted for processing, not done.** A tool description that lets a model
read a 202 as "deployed" would be wrong, and the implementation plan did not capture this.

This composes with the rule that a timed-out write is an unknown outcome rather than a failed one:
an accepted-but-asynchronous write is in the same category. Both are resolved the same way — read
the resource back. For a deployment that is the deployment listing with a page size of one; for a
reboot it is the server health read.

## Why the narrower status endpoint does not earn a tool

`GET …/deployments/status` exists and is synchronous, so it looked like the natural read-back
companion. It returns `{ status, started_at }` — a **strict subset** of what a deployment listing
row already carries (`status`, `started_at`, `ended_at`, `created_at`, `updated_at`, `type` and the
nested `commit`).

Listing deployments with a page size of one therefore answers "what is this site's deployment state
now?" with strictly more detail, in the same single request, from the same two identifiers. There is
no access-pattern advantage either, since both are one call.

A narrower duplicate has to justify itself on access pattern rather than on returning less. This one
cannot, so the tool surface stays at twelve.

## Consequence: the reset never has to be issued blind

Whether the reset is safe on a site with no stuck deployment is a question nobody needs answered,
because no agent needs to ask it blind. Read the most recent deployment first, and reset only when
the state is genuinely stuck — a status of `deploying`, `pending` or `queued` whose `started_at` is
long past. Deployments are capped at ten minutes by Forge and fail automatically beyond that, so
"long past" has a concrete meaning.

That pattern uses a tool that already ships. The reset tool's description must direct a model to it
rather than inviting a blind reset, and must not present an asynchronous reset as a completed one.
