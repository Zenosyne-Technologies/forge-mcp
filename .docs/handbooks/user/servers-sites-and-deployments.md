---
doc: Servers, sites and deployments — what you can ask about
type: handbook
status: active
summary: What you can ask about your servers, sites and deployments through list_servers, get_server, get_server_status, list_sites, get_site, get_deployments and get_deployment_script — what comes back, how to get more results, what is deliberately never shown, why a name can look different, and how to tell whether a shown deployment script is exact.
keywords: [list_servers, get_server, get_server_status, list_sites, get_site, get_deployments, get_deployment_script, pagination, cursor, page_size, deployment status, deployment script, server health, emoji, invisible characters]
level: project
audience: user
module: servers, sites and deployments
sources:
  - src/tools/servers.ts
  - src/tools/sites.ts
  - src/tools/common.ts
  - src/upstream-text.ts
related:
  - "[[configuration]]"
  - "[[error-messages]]"
  - "[[deploying-and-server-actions]]"
created: 2026-09-22
updated: 2026-09-22
---

# Servers, sites and deployments — what you can ask about

## What you can ask

- **"Which servers do I have, and what state are they in?"** — `list_servers` lists every server: its id, name, hosting provider, region, both IP addresses, SSH port, PHP version, database type, timezone, and whether it is ready, connected, and its database, Redis and OPcache are up.
- **"Tell me about this one server."** — `get_server`, once you already have its id from a `list_servers` answer. It gives back the same information, for just that one server.
- **"Is this server healthy?"** — `get_server_status` gives a shorter, health-only answer for one server: connected, ready, and whether its database, Redis and OPcache are up, plus its PHP version. Nothing about how busy it is — see below.
- **"What sites are on this server?"** — `list_sites`, given a server id. For each site: its id, domain, web address, application type, repository and branch, and deployment status.
- **"Tell me about this one site."** — `get_site`, given just a site id — you don't need to know which server hosts it.
- **"Did the last deploy work? Which commit is live?"** — `get_deployments` lists a site's deployment history, newest first: each one's status, what started it, the commit that shipped, and when it started and ended.
- **"What will run the next time this site deploys?"** — `get_deployment_script` gives the actual script Forge will run, and whether the site's saved environment settings are loaded before it runs.

Every server and site is identified by a number, never by a name — nothing about the number itself says whether it's your staging box or your production one. Double-check which id you mean before asking about a specific server, site, or deployment.

`get_site` only needs a site id. `get_deployments` and `get_deployment_script` both need a server id and a site id.

## What comes back

Every answer opens with a short notice that the values in it were written by whoever manages your Forge account, not generated here — that's normal, not a sign anything went wrong.

A server's health answer names the server it actually describes, which is worth noting if it ever looks different from the one you asked about — trust the one named in the answer.

"Healthy" means connected and ready, with its database, Redis and OPcache reported as up — it does not mean "not busy." **Forge no longer reports CPU, memory or load-average figures at all**, so nothing here can tell you how loaded a server is, only whether it's up and reachable.

A deployment's status is always one of: `queued`, `pending`, `deploying`, `finished`, `failed`, `failed-build`, or `cancelled`.

## Getting more results

Lists of servers, sites and deployments come back a page at a time:

- Ask for up to 100 rows per page (the default is 50).
- To see the next page, pass back the `next_cursor` value the previous page gave you.

Every page also tells you `count` (how many rows are actually in it), `has_more` (whether more rows exist beyond this page), and `next_cursor` (what to pass back for the next page, or nothing if there isn't one). Watch for `has_more` being true while `next_cursor` is empty — that means more rows exist but can't currently be reached by paging; a `notes` field on the page will say so in plain words.

A page is also capped at a total size, and Forge itself sometimes returns more rows than were asked for. Either way, nothing is ever dropped silently — if rows had to be left off, `notes` says how many and that paging further will not surface them; ask again with a smaller page size instead.

## What is never shown, on purpose

A few things are deliberately kept out of every answer:

- The secret link that triggers a deployment for a site — anyone holding it can set off a deploy, so it is never repeated back.
- Server key material and credential identifiers.
- Shared-path targets.
- Everything Forge normally bundles alongside a single site — its server record, tags, deployment history, and firewall/redirect rules. Asking about one site gives you that site and nothing else; ask about its server, deployments, and so on separately.

The deployment script itself is only ever given out when you specifically ask what will run next — it never appears inside a list of sites or servers.

## Why a name can look slightly different from what you see in the Forge dashboard

A server name, a site domain, a git branch — any text written by whoever manages your Forge account — can come through looking very slightly different from what the Forge dashboard shows:

- A character that would otherwise be invisible is quietly removed.
- An unusual or exotic character is shown as a plain space.
- An emoji built from several joined characters (a flag, a family) can arrive as its separate pieces, and a colour emoji can lose its colour.
- Accented letters, and the marks used by scripts such as Devanagari, Thai and Arabic, are kept and read correctly.

Nothing changes in Forge itself, and nothing is renamed — this only affects how the text is repeated back to you here. If a name looks off, the Forge dashboard always shows the real, unmodified value.

## Is a shown deployment script exact?

A deployment script keeps its line breaks, blank lines, indentation and spacing exactly as written — that's the one place where structure like that is preserved, because a script's layout is part of what it says.

Two things tell you whether what you're shown is exactly what Forge has stored:

- If the script is unusually long, only the beginning is shown, and this is said plainly, along with a warning that what actually runs continues further than what you see.
- If anything in the script had to be removed or replaced for the reasons described above, that is also said plainly.

If either of those notes appears, treat the script you were shown as a close, informative copy rather than a guaranteed byte-for-byte one, and check the Forge dashboard directly before relying on it for anything that has to be exact.

## What this won't help with

This only covers reading information about existing servers, sites and deployments — it never changes anything. Deploying a site, rebooting a server, clearing a stuck deployment, replacing what a deployment runs, and turning automatic deploy-on-push on or off are covered in [[deploying-and-server-actions]] instead. This page also has nothing to do with provisioning a new server, managing DNS or certificates, administering a database, or the Laravel-specific tools some sites use (Horizon, Octane, Pulse, Reverb) — those are handled elsewhere.

## See also

[[configuration]] for how the environment this runs in is set up, [[error-messages]] for what it means when a request about a server or site fails and quotes text Forge itself reported, and [[deploying-and-server-actions]] for the five actions that can actually change a server or site.
