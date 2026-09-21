---
doc: Configuring forge-mcp
type: handbook
status: active
summary: The environment variables forge-mcp reads, what happens with one Forge organization versus several, what to do about each organization-resolution error message, and how to gate its tools in an MCP client using their annotations.
keywords: [configuration, forge-org, forge-api-key, environment, organization, troubleshooting, annotations, readOnlyHint, destructiveHint, idempotentHint, gating]
level: project
audience: admin
module: configuration
sources:
  - src/org.ts
  - src/client.ts
  - src/tools/index.ts
related:
  - "[[organization-resolution]]"
  - "[[error-messages]]"
  - "[[servers-sites-and-deployments]]"
created: 2026-09-02
updated: 2026-09-22
---

# Configuring forge-mcp

## Environment variables

`FORGE_API_KEY` is required. `FORGE_ORG` is optional and only matters if your token can see more than one Forge organization.

## What happens on the first tool call

forge-mcp does not check which organization it will act on until the first tool is actually called — not when it starts up. That is deliberate: checking at startup would mean a Forge outage keeps the server from connecting at all; checking lazily means it connects normally, and at worst one tool call fails with a message explaining why.

- **Your token sees exactly one organization** — nothing to configure. It is picked automatically and silently, every time, for the life of the running server.
- **Your token sees more than one, and `FORGE_ORG` is not set** — the first tool call fails with a list of the organization slugs your token can see (up to 10, plus a count of any more). Set `FORGE_ORG` to the one you want and restart the server.
- **`FORGE_ORG` is set** — it is used as-is (after trimming surrounding whitespace); no lookup happens at all. A blank value is treated the same as not setting it.

Once the server has answered this question, it does not ask Forge again for the rest of that run. Restart the process to make it re-check — for example, after your token's organization access has changed.

## Error messages and what to do

| You see | What it means | What to do |
|---|---|---|
| `FORGE_ORG is not a usable organization slug...` | The value contains something other than letters, digits, `.`, `_`, `-` — a slash or a `..` segment, typically | Fix the value in your environment; it is never echoed back into the message |
| `Forge rejected the API token (401)...` | `FORGE_API_KEY` is missing, invalid, or expired | Issue a new token in your Forge API settings, set `FORGE_API_KEY`, restart |
| `Forge refused this server's organization lookup (403)...` | The token is valid but lacks the scope to list organizations | Grant it organization access, or set `FORGE_ORG` directly, then restart |
| `This Forge token can see no organizations...` | There is nothing for the server to point itself at | Add the token to an organization in Forge |
| `This token can see N organizations...` | More than one is visible and `FORGE_ORG` is not set | Set `FORGE_ORG` to one of the listed slugs, restart |
| `Forge's response to GET /orgs did not...` | Forge returned a shape this server does not recognize | Set `FORGE_ORG` directly to bypass the lookup |

Every one of these is permanent for the life of the running process — the server does not retry the same question on its own, so a restart is what makes it try again after the underlying cause is fixed. A plain network error, or a `429`/`5xx` from Forge, is different: those are retried automatically on the next tool call, no restart needed.

## Request timeout

Every Forge API request is capped at 30 seconds. If Forge itself hangs, forge-mcp aborts the call and reports the timeout rather than hanging indefinitely — there is nothing to configure here.

Read that report for what it says, which is narrower than "the call failed": no answer came back within 30 seconds. The request may well have reached Forge and been carried out in full, with only the reply lost on the way back.

- **Every tool this server exposes today only reads** — listing servers, listing sites, fetching one server. A timeout on one of those costs nothing but a wasted round trip, so just ask again.
- **Once a tool can change something** — trigger a deployment, reboot a server, rewrite a deployment script — a timeout on it is an *unknown* outcome, not a failed one. Do not repeat the call, and do not let an agent repeat it, on the assumption that nothing happened: check in the Forge dashboard, or with a read-only tool, whether the action actually took effect, and send it again only if it did not.

## Gating tools in an MCP client

Every tool this server exposes carries annotations that describe its risk: `readOnlyHint`, `destructiveHint`, `idempotentHint`. All seven read tools — `list_servers`, `get_server`, `get_server_status`, `list_sites`, `get_site`, `get_deployments`, `get_deployment_script` — carry `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`.

An MCP client that gates tool calls — auto-approving safe ones, asking before a risky one, deciding whether a retry after a timeout is safe — can read these flags instead of keeping its own hand-maintained list of which forge-mcp tools are safe. If your client supports policy based on annotations, these seven currently qualify for the least-restrictive tier: calling one twice in a row is exactly as safe as calling it once, and nothing about your Forge account changes as a result.

Configure this now rather than after the fact: the write tools planned for stage 3 of this project will carry `destructiveHint: true`, and a client already gating on annotations picks that up automatically the moment those tools land, with no hand-kept list to update.

## See also

[[organization-resolution]] for how this works internally. [[error-messages]] for what it means when a failed tool call quotes text Forge itself reported. [[servers-sites-and-deployments]] for what these tools let you ask, in plain language.
