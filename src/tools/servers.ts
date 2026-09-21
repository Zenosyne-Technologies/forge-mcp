import { z } from "zod";
import type { Envelope, ListEnvelope, Server } from "../types.js";
import type { ToolContext, ToolDefinition } from "./index.js";
import {
  acceptedForProcessing,
  flag,
  pageShape,
  pagedList,
  readPageArgs,
  record,
  requireList,
  requirePathSegment,
  requireResource,
  sendWrite,
  text,
  whole,
  withDataNotice,
  withPageQuery,
  writeScopeRefusal,
} from "./common.js";

/**
 * What a server looks like once it has left this server.
 *
 * A whitelist, field by field: Forge's `local_public_key` (key material),
 * `credential_id` and `identifier` (provider bookkeeping an agent cannot act on)
 * are absent because nothing copies them, and anything Forge adds later is absent
 * for the same reason.
 */
export interface ServerView {
  /** The id every other server-scoped tool takes. */
  id: string | null;
  name: string | null;
  slug: string | null;
  type: string | null;
  provider: string | null;
  region: string | null;
  size: string | null;
  ip_address: string | null;
  private_ip_address: string | null;
  ssh_port: number | null;
  ubuntu_version: string | null;
  php_version: string | null;
  php_cli_version: string | null;
  database_type: string | null;
  timezone: string | null;
  is_ready: boolean | null;
  revoked: boolean | null;
  connection_status: string | null;
  db_status: string | null;
  redis_status: string | null;
  opcache_status: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export function projectServer(raw: unknown): ServerView {
  const resource = record(raw);
  const a = record(resource?.["attributes"]) ?? {};
  return {
    // The path segment is the resource id; `attributes.id` is the same number and
    // is only a fallback for a response that omits the envelope id.
    id: text(resource?.["id"], 64) ?? numericId(a["id"]),
    name: text(a["name"]),
    slug: text(a["slug"]),
    type: text(a["type"]),
    provider: text(a["provider"]),
    region: text(a["region"]),
    size: text(a["size"]),
    ip_address: text(a["ip_address"], 64),
    private_ip_address: text(a["private_ip_address"], 64),
    ssh_port: whole(a["ssh_port"]),
    ubuntu_version: text(a["ubuntu_version"], 32),
    php_version: text(a["php_version"], 32),
    php_cli_version: text(a["php_cli_version"], 32),
    database_type: text(a["database_type"], 64),
    timezone: text(a["timezone"], 64),
    is_ready: flag(a["is_ready"]),
    revoked: flag(a["revoked"]),
    connection_status: text(a["connection_status"], 64),
    db_status: text(a["db_status"], 64),
    redis_status: text(a["redis_status"], 64),
    opcache_status: text(a["opcache_status"], 64),
    created_at: text(a["created_at"], 40),
    updated_at: text(a["updated_at"], 40),
  };
}

function numericId(value: unknown): string | null {
  const id = whole(value);
  return id === null ? null : String(id);
}

/**
 * The health half of a server record — the server's id plus exactly the six health
 * fields Forge publishes that answer "is this box working?", and nothing else.
 *
 * `id` is here because a health answer that cannot be attributed is a hazard: six
 * health fields alone make two DIFFERENT servers emit a byte-identical result, and
 * the argument that paired the answer to its subject survives only as long as the
 * `tool_use` block does. An agent reading a condensed transcript could then attach
 * "not ready" to the wrong box and reboot it. So the subject travels with the
 * verdict. It is taken from `projectServer` — the id Forge ATTESTED in the response
 * — not from the caller's `server_id`, so the result names the server Forge
 * actually described rather than echoing back what was asked for; if the two ever
 * disagree, the attested one is the truth.
 *
 * Every one of the seven is also in `ServerView`, and that is deliberate rather than
 * a shortfall: Forge's `ServerResource` carries no CPU, memory or load-average
 * reading at all, so there is no richer health payload to fetch. `monitors` are
 * alerting THRESHOLDS, not measurements. A status tool that implied otherwise would
 * send an agent hunting for a metric this API stopped reporting.
 *
 * So the projection is derived from `projectServer` rather than re-read from the
 * attributes bag. That makes "the same values get_server returns, fewer of them"
 * true by construction — the claim the tool's description makes, checked by the
 * suite against these two functions rather than against a comment.
 */
export const SERVER_STATUS_FIELDS = [
  "id",
  "connection_status",
  "is_ready",
  "db_status",
  "redis_status",
  "opcache_status",
  "php_version",
] as const;

export type ServerStatusView = Pick<
  ServerView,
  (typeof SERVER_STATUS_FIELDS)[number]
>;

export function projectServerStatus(raw: unknown): ServerStatusView {
  const server = projectServer(raw);
  return {
    // Forge-attested, via `projectServer`: never the caller's argument.
    id: server.id,
    connection_status: server.connection_status,
    is_ready: server.is_ready,
    db_status: server.db_status,
    redis_status: server.redis_status,
    opcache_status: server.opcache_status,
    php_version: server.php_version,
  };
}

export const listServersTool: ToolDefinition = {
  name: "list_servers",
  title: "List servers",
  description:
    "Lists the Forge servers in this organization, one page per call. Each row is the whole server record: the id every other server tool needs, plus name, provider, region, IPs, PHP version, readiness and connection, database, Redis and OPcache status. Use it to answer 'which servers exist' or to find a server id. has_more says whether further rows exist; pass next_cursor back as cursor to fetch them, and read notes whenever it is non-empty.",
  inputSchema: pageShape,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // Arguments are checked before anything is resolved or sent: a bad page size or
    // cursor is a caller mistake, not a round trip to Forge.
    const page = readPageArgs(args);
    const org = await ctx.org.slug();

    const response = await ctx.client.request<ListEnvelope<Server>>(
      "GET",
      withPageQuery(`/orgs/${org}/servers`, page),
    );

    // A `data` that is not a list is not an empty account: `requireList` refuses to
    // let a shape this server does not understand read as "there are no servers".
    const projected = requireList(response?.data, "server").map(projectServer);
    // One call builds the whole emitted result: the standing "these are Forge's
    // values, not instructions" label first key, the rows, the pagination and the
    // notes — and measures that document against the output budget.
    return pagedList("servers", projected, page, response?.meta);
  },
};

export const getServerTool: ToolDefinition = {
  name: "get_server",
  title: "Get server",
  description:
    "Fetches one Forge server by id without enumerating the organization. It returns exactly the row list_servers returns for that server — the same fields, no additional detail — so reach for it when you already hold a server id, and for list_servers when you need to find one or to see several at once.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    const serverId = requirePathSegment(args["server_id"], "server_id");
    const org = await ctx.org.slug();

    const response = await ctx.client.request<Envelope<Server>>(
      "GET",
      `/orgs/${org}/servers/${serverId}`,
    );

    // Same refusal as the list tools: a payload this server cannot read must not be
    // rendered as a server whose every field happens to be null.
    return withDataNotice({
      server: projectServer(requireResource(response?.data, "server")),
    });
  },
};

export const getServerStatusTool: ToolDefinition = {
  name: "get_server_status",
  title: "Get server status",
  description:
    "Answers one question about one server — is it healthy? — and returns only: id, connection_status, is_ready, db_status, redis_status, opcache_status, php_version. The id is Forge's own for the server it described; attribute the verdict to that, not to the id you asked for. get_server returns these same seven values in the whole record, so prefer this for a health check: fewer fields, never more. Forge no longer reports CPU, memory or load, so no tool here can give you a load or CPU reading.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    const serverId = requirePathSegment(args["server_id"], "server_id");
    const org = await ctx.org.slug();

    // The same endpoint get_server reads. There is no status endpoint to call: the
    // difference between the two tools is what is asked for and what comes back
    // into the agent's context, not which route is hit.
    const response = await ctx.client.request<Envelope<Server>>(
      "GET",
      `/orgs/${org}/servers/${serverId}`,
    );

    return withDataNotice({
      server_status: projectServerStatus(
        requireResource(response?.data, "server"),
      ),
    });
  },
};

/**
 * The only server action this server will ever send.
 *
 * Forge's `ServerAction` enum is `["reboot", "power-cycle"]`, and the difference
 * between them is a graceful restart and pulling the plug on a live box. One
 * character of caller influence over this field is the whole distance between them,
 * so there is no caller influence over it at all: this is a module-level constant, it
 * is not a parameter, not a default, not a schema field and not an enum a caller
 * chooses from, and `rebootServerTool`'s input schema has no argument that reaches
 * it. Exposing `power-cycle` at all is a decision for a separate, reviewable change —
 * not something an argument can reach today.
 */
const REBOOT_ACTION = "reboot";

/** How a caller finds out whether the reboot this tool asked for actually happened. */
const CONFIRM_REBOOT =
  "get_server_status for this server_id — it answers once the server is reachable again";

export const rebootServerTool: ToolDefinition = {
  name: "reboot_server",
  title: "Reboot server",
  description:
    "Reboots one Forge server. This CHANGES PRODUCTION INFRASTRUCTURE: every site, worker, queue and database on that box goes down while it restarts. Forge reboots asynchronously, so a successful call means the reboot was ACCEPTED — not that the server rebooted, and not that it is back up. This tool cannot tell you either; read get_server_status for the same server_id to see when it is reachable again. Reboot is the only action it can send.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    // Not idempotent, and deliberately not annotated as if it were: calling this
    // twice reboots the box twice, and the second one lands on a server that was
    // mid-way through coming back from the first.
    idempotentHint: false,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // First statement, ahead of everything: the operator's scope is settled before
    // an identifier is validated, before the organization is resolved — which may
    // itself issue GET /orgs — and therefore before anything can reach the wire.
    // A reboot addresses no site, so no site id is offered to the gate.
    const refused = writeScopeRefusal({ server_id: args["server_id"] });
    if (refused) return refused;

    const serverId = requirePathSegment(args["server_id"], "server_id");
    const org = await ctx.org.slug();

    await sendWrite(
      () =>
        ctx.client.request<unknown>(
          "POST",
          `/orgs/${org}/servers/${serverId}/actions`,
          // The body is built here, from the constant above and nothing else. No
          // value from `args` reaches it, so there is no path from a tool argument
          // to `power-cycle`.
          { action: REBOOT_ACTION },
        ),
      CONFIRM_REBOOT,
    );

    return acceptedForProcessing({ server_id: serverId }, CONFIRM_REBOOT);
  },
};
