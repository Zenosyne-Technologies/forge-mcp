# forge-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that exposes
[Laravel Forge](https://forge.laravel.com) to AI agents — servers, sites and deployments, through
twelve curated tools.

> **Status: in development.** The project scaffolding and design are in place; the tools are being
> implemented. It is not yet published to npm and is not yet usable. See
> [the implementation plan](.docs/plans/forge-mcp-implementation.md) for the build order.

## Why this exists

Laravel Forge discontinued **API v1 on 2026-08-31**. Integrations pointed at
`https://forge.laravel.com/api/v1` now receive `404` and the Forge application shell rather than
JSON — the routes were removed, not deprecated in place.

The current API lives at `https://forge.laravel.com/api` and is **organization-scoped**: 141 of its
159 paths sit under `/orgs/{organization}/…`, a segment v1 had no equivalent for. Resource
addressing, the deployment-state verbs and the quick-deploy concept all moved, so this is a fresh
implementation written against the current API rather than a port of an older one.

## Configuration

| Variable | Required | Purpose |
|---|---|---|
| `FORGE_API_KEY` | yes | A Forge API token from [your API settings](https://forge.laravel.com/profile/api) |
| `FORGE_ORG` | only if you belong to more than one organization | Organization slug, e.g. `acme-ltd` |
| `FORGE_WRITES_ENABLED` | to use any write tool | `1` enables them. Anything else, including unset, leaves them off |
| `FORGE_WRITABLE_SERVER_IDS` | no | Comma-separated server ids a write may address. Unset means any |
| `FORGE_WRITABLE_SITE_IDS` | no | Comma-separated site ids a site-scoped write may address. Unset means any |

If your token sees exactly one organization, it is resolved automatically on the first tool call
and `FORGE_ORG` is unnecessary. With more than one and no `FORGE_ORG` set, the server fails with an
error naming the slugs available to you.

Every value is trimmed. A blank `FORGE_WRITES_ENABLED` counts as not set, as `FORGE_ORG` does — a
blank switch is off either way. The two allowlists are read by **presence** instead: setting one to
anything, blank included, means you meant to narrow, so `FORGE_WRITABLE_SERVER_IDS="   "` permits
nothing rather than everything. Remove the variable to lift a narrowing.

Your token is read from the environment and is never written to logs, error messages or tool
output.

### Writes are off by default

**A fresh install cannot deploy, reboot or reset anything.** The three write tools registered today
(`deploy_site`, `reset_deployment_state`, `reboot_server` — see [Tools](#tools)) are visible, and
every one of them refuses until an operator sets `FORGE_WRITES_ENABLED=1` and restarts the server:

```bash
FORGE_WRITES_ENABLED=1                 # exactly "1" — not true, yes, on, or a typo
FORGE_WRITABLE_SERVER_IDS=1001,1002    # optional: only these servers
FORGE_WRITABLE_SITE_IDS=5001           # optional: only these sites
```

That trade is deliberate, and you meet its cost on day one: the first `deploy_site` an agent tries
will not deploy. It was chosen anyway, because the alternative is an install that can reboot
production out of the box, and the default is what most installs keep.

An allowlist that is absent narrows nothing; one that is present permits only the ids it names,
matched exactly (`007` is not `7`). A site-scoped write must satisfy **both** lists — which of them
apply is decided by the tool's own declared arguments, not by what a caller passes. A list that is
present and names nothing — `,` or `"   "` — permits nothing. `reboot_server` addresses a server
only, never a site — it takes down every site on the box and names none of them — so
`FORGE_WRITABLE_SITE_IDS` cannot apply to it and does not narrow it; only
`FORGE_WRITABLE_SERVER_IDS` does. To keep an agent away from a server entirely, including its
reboot, name it in that list.

Until then — and for any id outside the allowlists — a write tool returns the same refusal: a
result, not an error, saying that this server is configured not to perform the write, that nothing
was sent to Forge, and which variable an operator would set. It is identical for every tool, every
reason and every id, so it says nothing about whether an id exists or whether your token can see
it.

This is the one control here that is not advisory. `destructiveHint` is a hint a client may ignore
and a tool description is text a model can be argued past, but a deployment listing carries commit
messages, authors and branch names written by anyone who can push to the deployed repository — and
that text cannot argue with a comparison against this server's own environment, made before a
request exists. No tool argument reaches it.

This scope belongs to **this running server process**, not to your Forge token. The same token,
used from a second forge-mcp instance that leaves these variables unset, from a different MCP
server, or from one `curl` request against the Forge API directly, reaches every server and site
your organization access allows — none of that is narrowed by anything set here. Narrowing the
credential itself is a separate, complementary control: check your Forge account's own API token
settings for scoping a token more narrowly, and see
[the admin handbook's configuration page](.docs/handbooks/admin/configuration.md) for the fuller
explanation of what this narrows and what it does not.

## Tools

Seven read tools:

| Tool | What it does |
|---|---|
| `list_servers` | List the organization's servers |
| `get_server` | Full detail for one server |
| `get_server_status` | Health of one server — connection, database, Redis, OPcache, readiness |
| `list_sites` | List the sites on a server |
| `get_site` | Full detail for one site |
| `get_deployments` | Deployment history for a site |
| `get_deployment_script` | The current deployment script for a site |

Three write tools are registered today, and **change production infrastructure**:

| Tool | What it does |
|---|---|
| `deploy_site` | Trigger a deployment |
| `reset_deployment_state` | Clear a stuck deployment state |
| `reboot_server` | Reboot a server |

Two more are planned, to bring the total to five, and are **not registered yet** — calling them is
not possible today:

| Tool (planned) | What it does |
|---|---|
| `update_deployment_script` | Replace a site's deployment script |
| `set_push_to_deploy` | Enable or disable push-to-deploy |

Every registered tool declares MCP annotations (`readOnlyHint`, `destructiveHint`), so a client can
require confirmation for the write tools without maintaining its own list; the two planned tools are
expected to carry the same write annotations when they land. This matters more than it may appear:
these tools address infrastructure by numeric id, and nothing distinguishes a staging server from a
production one except the number. That is also why the write tools are off until an operator names
the numbers — see [Writes are off by default](#writes-are-off-by-default).

### Tools you will not find here

Forge no longer reports server load — `ServerResource` carries no CPU, memory or load-average
field, and monitors are alerting thresholds rather than a metrics read. `get_server_status` returns
the health fields that do exist instead of inventing a number.

Provisioning, DNS, certificates, database administration and the Laravel integration endpoints
(Horizon, Octane, Pulse, Reverb) are all reachable in the API and deliberately out of scope. A
server that surfaces all 159 paths makes an agent's tool selection worse, not better.

## Development

```bash
npm install
npm run build      # tsc
npm run dev        # tsx src/index.ts
npm test           # vitest
```

Requires Node 20 or newer. The server speaks MCP over stdio, so there are no ports to bind.

Tests run against recorded fixtures with `fetch` mocked. The opt-in integration suite makes
read-only calls only — no test deploys, reboots or rewrites a script.

## License

MIT — see [LICENSE](LICENSE).
