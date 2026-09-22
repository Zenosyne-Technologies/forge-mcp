---
doc: Configuring forge-mcp
type: handbook
status: active
summary: The environment variables forge-mcp reads, why writes are off until an operator opts in and exactly what that first refusal looks like, how FORGE_WRITES_ENABLED and the two id allowlists are parsed, why this scope narrows the server process rather than the Forge token, what happens with one Forge organization versus several, what to do about each organization-resolution error message, and how to gate its tools in an MCP client using their annotations.
keywords: [configuration, forge-org, forge-api-key, forge-writes-enabled, forge-writable-server-ids, forge-writable-site-ids, write scope, allowlist, default off, first run, environment, organization, troubleshooting, annotations, readOnlyHint, destructiveHint, idempotentHint, gating, process-scoped, token scoping]
level: project
audience: admin
module: configuration
sources:
  - src/org.ts
  - src/client.ts
  - src/tools/common.ts
  - src/tools/index.ts
related:
  - "[[organization-resolution]]"
  - "[[error-messages]]"
  - "[[servers-sites-and-deployments]]"
  - "[[write-path]]"
  - "[[write-tools]]"
  - "[[deploying-and-server-actions]]"
created: 2026-09-02
updated: 2026-09-22
---

# Configuring forge-mcp

## Environment variables

| Variable | Required | What it does |
|---|---|---|
| `FORGE_API_KEY` | yes | Your Forge API token |
| `FORGE_ORG` | only with more than one organization | The organization slug to act on |
| `FORGE_WRITES_ENABLED` | to perform any write at all | `1` enables the write tools. Anything else, including unset, disables them |
| `FORGE_WRITABLE_SERVER_IDS` | no | Comma-separated Forge server ids a write may address. Unset means "any" |
| `FORGE_WRITABLE_SITE_IDS` | no | Comma-separated Forge site ids a site-scoped write may address. Unset means "any" |

Every value is trimmed, so a stray newline out of a shell profile is not part of it.

The three write variables then split on one point, and the split is deliberate:

- **`FORGE_WRITES_ENABLED` is a switch.** Blank counts as not set — `FORGE_WRITES_ENABLED=""` is an operator who set nothing, and both readings of a blank switch are *off*, so nothing is lost by treating them alike. This is the same rule `FORGE_ORG` documents.
- **The two allowlists are read by presence.** Setting one — to anything, including blank — means you meant to narrow, and what you named is what is permitted. `FORGE_WRITABLE_SERVER_IDS="   "` therefore permits **nothing**, exactly as `FORGE_WRITABLE_SERVER_IDS=","` does. To lift a narrowing, **remove the variable**; do not blank it.

Changing any of them takes effect when the server is restarted. Nothing in a conversation, a tool argument, a Forge response or a deployment script can change them while it runs.

## Writes are off until you turn them on

**A fresh install of forge-mcp will not deploy, reboot, reset, replace a deployment script or turn on push-to-deploy.** All five write tools are registered and visible, and every one of them refuses until you set `FORGE_WRITES_ENABLED=1`.

That is a deliberate trade, and it has a cost you will meet on day one: the first `deploy_site` an agent tries will not deploy. It was chosen anyway, because the alternative is an install that can reboot production out of the box, and the default is what most installs keep. These tools address infrastructure **by numeric id**, and nothing distinguishes a staging server from a production one except the number — so until you say which numbers, the answer is none of them.

It also matters *what* an agent is reading when it decides to call a write tool. A deployment listing carries commit messages, git authors and branch names, and those are written by anyone who can push a branch to the deployed repository — not only by you. Text like that can argue with a model. It cannot argue with this: the check is a comparison against this server's own environment, made before a request exists, and no wording in any tool result can move it.

### Turning writes on

```bash
FORGE_WRITES_ENABLED=1
```

**Exactly `1`, and nothing else.** Not `true`, not `yes`, not `on`, not `enabled`, in any capitalisation — all of those leave writes **off**, as does `0`, an empty value, or a typo. The rule is one character on purpose: a word has near-misses that look right, and `1` does not. If you guess wrong the tools keep refusing, and the refusal spells out the value that works.

Surrounding whitespace is trimmed, so `FORGE_WRITES_ENABLED=" 1 "` enables writes.

### Narrowing which ids may be written to

Enabling writes lets **this server** send a write to any server or site your token can see — nothing about the token itself changes. The two allowlists narrow what this server will act on:

```bash
FORGE_WRITES_ENABLED=1
FORGE_WRITABLE_SERVER_IDS=1001,1002
FORGE_WRITABLE_SITE_IDS=5001
```

- **Absent means unrestricted.** A list that is not in the environment at all does not narrow anything.
- **Present means only these.** Ids are separated by commas, each one is trimmed (`1001, 1002` is fine), and each is matched **exactly as a string**: `007` does not match `7`, because Forge issued one of those and not the other.
- **A list that is present and names nothing permits nothing** — `,`, `" , "`, and a blank `"   "` alike. You set the variable, so you meant to narrow; a narrowing that silently became "no limit" is the mistake this exists to prevent, and blanking a list is one keystroke away from emptying it. **Remove the variable to lift a narrowing.** This is the one place these variables do *not* follow the `FORGE_ORG` blank-is-unset rule, and the paragraph above says why.
- **Both lists are checked, not whichever is set.** `deploy_site` and `reset_deployment_state` address one site on one server, so they must satisfy `FORGE_WRITABLE_SITE_IDS` **and** `FORGE_WRITABLE_SERVER_IDS`. Listing a site does not exempt its server.
- **`reboot_server` is not narrowed by the site list.** A reboot takes down every site on the box and names none of them, so only `FORGE_WRITABLE_SERVER_IDS` constrains it. To keep an agent away from a server entirely, name servers.

Ids come from `list_servers` and `list_sites` — the same values the tools take as arguments.

### What this narrows, and what it does not

`FORGE_WRITES_ENABLED` and the two allowlists are read from **this running server's own environment**, on every write, and they change nothing about your Forge token. They are a property of this process, not of the credential it uses.

That has a consequence worth stating plainly, because "only these servers" reads, at first glance, like a statement about the token: it is not. The same token, used by a second forge-mcp instance that leaves these variables unset, by an entirely different MCP server, or by one `curl` request against the Forge API directly, is narrowed by none of this — it reaches every server and site your organization access allows, exactly as if this server's allowlists did not exist. An operator who configures this server's allowlists and concludes that their *token's* blast radius is now one server has drawn the wrong conclusion from a real control.

If you want the credential itself narrowed — so that a leaked token, or any other tool that ends up holding it, cannot reach servers you did not intend — that is a property of the token, not of this server, and Forge's own API token settings are where it is set: check what your Forge account offers there for limiting a token's own reach (for example, issuing a separate, more narrowly scoped token for this server rather than reusing an account-wide one). The two controls are complementary, not redundant: this server's allowlists narrow what *this configured process* will attempt; scoping the token at Forge narrows what *the credential itself* can do, everywhere it is used.

### What you see when writes are not permitted

The tool returns a result rather than an error, because nothing failed: the server did what it is configured to do. It looks like this, identically, for every write tool and every id:

```json
{
  "refusal_notice": "This forge-mcp server is configured not to perform this write, so nothing was sent to Forge and nothing changed. Writes are off unless an operator sets FORGE_WRITES_ENABLED=1, …",
  "outcome": "refused_by_configuration",
  "operator_action": "To allow writes, set FORGE_WRITES_ENABLED=1 in this server's environment and restart it. …"
}
```

Three things about it are worth knowing before you meet it:

- **Nothing was sent to Forge.** Not the write, and not the organization lookup either. The refusal happens before a request exists, so there is nothing in your Forge audit trail and nothing that got half-way.
- **It is the same refusal every time.** Writes-off, a server outside the list and a site outside the list produce byte-identical text, and it never repeats the id you passed. It cannot tell you whether the id exists or whether your token can see it, because it never asked — which is exactly the point: an agent cannot use a refusal to map your infrastructure.
- **It is not a retryable failure and not a bug.** The wording says so at length, on purpose: it is read by a model that would otherwise try again, wait, or look for another tool that might work.

If you did not intend writes to be off, the fix is the variable and a restart. If you did, this is the system working.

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

- **Most of what this server exposes only reads** — listing servers, listing sites, fetching one server, and so on. A timeout on one of those costs nothing but a wasted round trip, so just ask again.
- **A tool that can change something is different** — `deploy_site`, `reboot_server`, `reset_deployment_state`, `update_deployment_script` and `set_push_to_deploy` all do, once writes are enabled and in scope. A timeout on one of those is an *unknown* outcome, not a failed one, whether or not the underlying Forge endpoint is synchronous — a dropped reply does not tell you whether the request landed. Do not repeat the call, and do not let an agent repeat it, on the assumption that nothing happened: check in the Forge dashboard, or with a read-only tool, whether the action actually took effect, and send it again only if it did not.

## Gating tools in an MCP client

Every tool this server exposes carries annotations that describe its risk: `readOnlyHint`, `destructiveHint`, `idempotentHint`. All seven read tools — `list_servers`, `get_server`, `get_server_status`, `list_sites`, `get_site`, `get_deployments`, `get_deployment_script` — carry `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`.

An MCP client that gates tool calls — auto-approving safe ones, asking before a risky one, deciding whether a retry after a timeout is safe — can read these flags instead of keeping its own hand-maintained list of which forge-mcp tools are safe. If your client supports policy based on annotations, these seven currently qualify for the least-restrictive tier: calling one twice in a row is exactly as safe as calling it once, and nothing about your Forge account changes as a result.

All five write tools — `deploy_site`, `reset_deployment_state`, `reboot_server`, `update_deployment_script` and `set_push_to_deploy` — carry `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`: not idempotent on purpose, because calling any of them twice repeats the action rather than confirming it. A client already gating on annotations needs no hand-kept list to require confirmation for these five; it picks them up the same way it picks up the read tools.

## See also

[[organization-resolution]] for how this works internally. [[error-messages]] for what it means when a failed tool call quotes text Forge itself reported. [[servers-sites-and-deployments]] for what these tools let you ask, in plain language.
