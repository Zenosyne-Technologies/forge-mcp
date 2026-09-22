---
doc: Write tools — per-tool reference
type: handbook
status: active
summary: The per-tool reference for deploy_site, reboot_server, reset_deployment_state, update_deployment_script and set_push_to_deploy — request shape, arguments, what each returns, and when to reach for it. The scope gate, the acceptance/completion split, the caller-supplied body and the standing-trigger authority change are the write-path page's rules; this page names arguments and result fields against them, it does not restate them.
keywords: [deploy_site, reboot_server, reset_deployment_state, update_deployment_script, set_push_to_deploy, AcceptedWriteResult, AppliedWriteResult, RefusedWriteResult, confirm_with, wrote, addressed, auto_source, MAX_SENT_SCRIPT_BYTES]
level: code
audience: developer
module: write tools
sources:
  - src/tools/index.ts
  - src/tools/common.ts
  - src/client.ts
related:
  - "[[write-path]]"
  - "[[read-tools]]"
  - "[[configuration]]"
  - "[[error-rendering]]"
  - "[[testing-strategy]]"
created: 2026-09-22
updated: 2026-09-22
---

# Write tools — per-tool reference

## Scope of this page

`deploy_site`, `reboot_server`, `reset_deployment_state`, `update_deployment_script` and `set_push_to_deploy` (all five defined in `src/tools/index.ts`) are the write surface. [[write-path]] owns the rules for this surface — the operator-set write scope gate applying to all five, why a write result structurally cannot carry an upstream byte, why a 202 is an acceptance rather than an outcome for the four asynchronous writes, `update_deployment_script`'s own caller-supplied body, and `set_push_to_deploy`'s own standing-trigger semantics — and this page links to it rather than repeating any of that. What follows is the reference: each tool's arguments, the request it sends, the result shape it returns, and when a caller reaches for it.

All five carry `annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }`. None is idempotent, and each tool's own comment in `src/tools/index.ts` says why a second identical call is not a safe no-op for that tool specifically.

`ForgeClient.request` (`src/client.ts`) applies one request timeout to every call a write tool makes, via `AbortSignal.timeout` — see [[write-path]] for what a write tool does with the outcome when that timeout fires.

## The two result shapes

Four tools return `AcceptedWriteResult` (`acceptedForProcessing`, `src/tools/common.ts`): `accepted_notice` (`ACCEPTED_NOT_DONE_LABEL`, fixed text, first key), `outcome: "accepted_for_processing"`, `addressed` (the ids `pathArgument` validated into the request path), and `confirm_with` (the read-back that resolves what happened). `update_deployment_script` alone returns `AppliedWriteResult` (`appliedSynchronously`): the same `addressed` and `confirm_with`, `applied_notice` (`APPLIED_SYNCHRONOUSLY_LABEL`) in place of `accepted_notice`, `outcome: "applied"`, and `wrote` — a description of the request body this server built, in place of anything read from Forge's response. See [[write-path]] for why neither shape has a field an upstream byte could occupy.

A call outside the operator's write scope returns `RefusedWriteResult` instead, before either shape is reached: `refusal_notice` (`WRITE_OUT_OF_SCOPE_LABEL`), `outcome: "refused_by_configuration"`, `operator_action`. Identical text for every tool, every reason, every id — see [[configuration]] for the exact strings and how the scope is set.

## `deploy_site`

| | |
|---|---|
| Arguments | `server_id`, `site_id` (both required strings) |
| Request | `POST /orgs/{org}/servers/{server_id}/sites/{site_id}/deployments`, no body |
| Result | `AcceptedWriteResult` |
| `confirm_with` | `get_deployments` for the same `server_id`/`site_id` with `page_size` 1 — the newest row's `status` is the answer (`CONFIRM_DEPLOYMENT`, shared with `reset_deployment_state`) |

Runs the site's current deployment script on the live server. Reach for it to trigger an ordinary deploy.

## `reboot_server`

| | |
|---|---|
| Arguments | `server_id` (required string) |
| Request | `POST /orgs/{org}/servers/{server_id}/actions`, body `{ "action": "reboot" }` |
| Result | `AcceptedWriteResult` |
| `confirm_with` | `get_server_status` for the same `server_id` — it answers once the server is reachable again |

`REBOOT_ACTION` is a module constant; no argument in the tool's `inputSchema` reaches the request body, so this tool can send `reboot` and nothing else. Reach for it to restart a server — every site, worker, queue and database on that box goes down while it restarts.

## `reset_deployment_state`

| | |
|---|---|
| Arguments | `server_id`, `site_id` (both required strings) |
| Request | `DELETE /orgs/{org}/servers/{server_id}/sites/{site_id}/deployments/status`, no body |
| Result | `AcceptedWriteResult` |
| `confirm_with` | `get_deployments` for the same `server_id`/`site_id` with `page_size` 1 (`CONFIRM_DEPLOYMENT`, same constant `deploy_site` uses) |

Clears a site's deployment state so it can deploy again. Reach for it only after `get_deployments` shows the newest row `deploying`, `pending` or `queued` with a `started_at` well past Forge's ten-minute deployment cap — nothing here can tell a wedged deploy from one still legitimately running, so it is never issued blind.

## `update_deployment_script`

| | |
|---|---|
| Arguments | `server_id`, `site_id` (required strings); `content` (required string); `auto_source` (optional, nullable boolean) |
| Request | `PUT /orgs/{org}/servers/{server_id}/sites/{site_id}/deployments/script`, body `{ content, auto_source? }` (`scriptWrite`, `src/tools/index.ts`) |
| Result | `AppliedWriteResult` — the only one of the five |
| `confirm_with` | `get_deployment_script` for the same `server_id`/`site_id` |

The only synchronous write: Forge publishes this operation as `sync` and answers `200` rather than `202`. It is also the only tool that reports `outcome: "applied"` rather than an acceptance — but the two are correlated, not causal: `appliedSynchronously` is called unconditionally, without this server inspecting what Forge actually returned, so a `202` on this same call would report `outcome: "applied"` exactly as this `200` does. The "done, not queued" guarantee this result carries rests on the endpoint's own published contract, not on anything observed in this exchange — see [[write-path]] for why, and for what would actually catch it if that contract ever changed. `content` replaces the whole script — it never appends. See [[write-path]] for the rules that govern the `content` and `auto_source` arguments themselves — byte-exactness, the `MAX_SENT_SCRIPT_BYTES` bound and why an over-length script is refused rather than truncated, and `auto_source`'s three wire-distinct states — this page does not repeat them. What belongs here is what the *result* then carries: `wrote` is a fifth field this result adds beside `applied_notice`, `outcome`, `addressed` and `confirm_with` (it has no counterpart on `AcceptedWriteResult`), recording `content_bytes`, `content_lines`, `content_sent_verbatim: true` (always `true`; there is no branch that could make it otherwise) and `auto_source` rendered as one of `AUTO_SOURCE_STATES`' four strings (`"omitted — no auto_source field was sent"`, `"null — sent explicitly as null"`, `"true — sent explicitly"`, `"false — sent explicitly"`). All four fields in `wrote` are measured from the request body this call built; none is read from Forge's response. Reach for it to replace a site's deployment script — read `get_deployment_script` first, since this call does not check that anything was read before it overwrites.

## `set_push_to_deploy`

| | |
|---|---|
| Arguments | `server_id`, `site_id` (required strings); `enabled` (required boolean, no default) |
| Request | `POST` (when `enabled` is `true`) or `DELETE` (when `false`) `/orgs/{org}/servers/{server_id}/sites/{site_id}/deployments/push-to-deploy`, no body — the direction travels in the HTTP method alone |
| Result | `AcceptedWriteResult` |
| `confirm_with` | `get_site` for the same `site_id` — `CONFIRM_PUSH_TO_DEPLOY.on` ("its `quick_deploy` field is the answer, and it reads `true` once Forge has turned push-to-deploy on") when enabling, `.off` (reads `false` once disabled) when disabling — one of two direction-specific sentences, not one generic instruction, because a caller re-reading the site needs to know which check it is making |

`enabled` is read through `argumentValue` and compared by type, not truthiness — a caller must send a literal boolean, and there is no toggle and no default direction. See [[write-path]] for what this tool actually does: it does not change a setting so much as move standing authority over who can run this site's deployment script. Reach for it deliberately, with that in mind, rather than reflexively alongside the other four — turning it on is the one call on this page whose effect outlives the call itself.

## See also

[[write-path]] for the rules this reference names arguments and results against; [[read-tools]] for `get_deployments`, `get_server_status`, `get_site` and `get_deployment_script`, the read-backs every `confirm_with` points to; [[configuration]] for the environment variables that gate all five and the exact refusal text; [[error-rendering]] for the failure-branch text a write shares with the read path.
