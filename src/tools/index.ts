import { z, type ZodRawShape } from "zod";
import type { ForgeClient } from "../client.js";
import type { OrganizationResolver } from "../org.js";
import {
  acceptedForProcessing,
  requirePathSegment,
  scopeVocabularyFault,
  sendWrite,
  withinWriteGate,
  writeScopeRefusal,
} from "./common.js";
import {
  getServerStatusTool,
  getServerTool,
  listServersTool,
} from "./servers.js";
import {
  getDeploymentScriptTool,
  getDeploymentsTool,
  getSiteTool,
  listSitesTool,
} from "./sites.js";

/** Everything a tool handler is given. */
export interface ToolContext {
  client: ForgeClient;
  org: OrganizationResolver;
}

/**
 * A tool's definition.
 *
 * `annotations` is not decoration: five of the twelve tools mutate production
 * infrastructure and address it by numeric id, so the read/write split must be
 * machine-readable rather than a naming convention a client has to know about.
 */
export interface ToolDefinition<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

/**
 * The registry.
 *
 * Populated per the build order: stage 1 adds list_servers, get_server and
 * list_sites; stage 2 the remaining read tools — get_server_status, get_site,
 * get_deployments and get_deployment_script, which completes the read surface;
 * stage 3 the five write tools.
 *
 * Order is the order a model sees in tools/list, so it reads as the path a caller
 * actually walks: servers, then one server, then that one server's health, then
 * that server's sites, then one site, then what has been deployed to a site and
 * what will run the next time one is. Each detail tool sits next to the list tool
 * that hands out the id it takes.
 *
 * The reads come first and the writes after them, which is the same walk one step
 * further: a caller finds the ids by reading, and only then has something to write
 * to. Within the writes, the two deployment ones sit next to each other because the
 * same read — get_deployments with a page size of one — both precedes a reset and
 * resolves either of them, and the reboot sits last because it is the coarsest thing
 * on this list: it takes down every site on the box, not one site's deployment.
 */
/* ----------------------------------------------------------- the write surface
 *
 * The three tools that change production infrastructure are DEFINED HERE, in the
 * module that gates them, and none of them is exported.
 *
 * They lived in `./servers.ts` and `./sites.ts` next to the read tools of the same
 * resource, which read well and left the ungated form one `import` away — and
 * exactly where the author of the next write tool would look for one to copy. That
 * nothing imported them was true and is not the point: the argument for moving the
 * gate to the registry was that a write tool cannot be ADDED without it, and an
 * exported `rebootServerTool` whose handler reboots a box with no scope check at all
 * is that argument's counterexample sitting in the repository. A check you can write
 * around is a check that will eventually be written around.
 *
 * So the ungated form is now unobtainable rather than merely unused: these consts are
 * module-private, `registered` is module-private, and `tools` — the only thing that
 * leaves this file, and what `src/index.ts` registers — has been through
 * `withWriteScope`. Their projections, coercions and read tools stay where they were;
 * only the definitions that mutate moved.
 */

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

const rebootServerTool: ToolDefinition = {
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
    // The operator's write scope is NOT checked here. It is applied by the registry
    // in `./index.ts`, ahead of this handler, so that no write tool — this one or a
    // later one — can be written without it. Nothing below runs unless the write is
    // in scope.
    const serverId = requirePathSegment(args["server_id"], "server_id");
    const org = await ctx.org.slug();

    await sendWrite(
      "reboot_server",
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

/**
 * How a caller finds out what a deployment write actually did.
 *
 * `get_deployments` with a page size of one, not the narrower
 * `GET …/deployments/status`: the listing row is a strict superset of that
 * endpoint's `{ status, started_at }`, in the same single request, from the same two
 * identifiers — see `.docs/researches/deployment-state-and-write-semantics.md`. One
 * constant, used by both deployment writes, because they are answered by the same
 * read and two copies of that sentence would drift.
 */
const CONFIRM_DEPLOYMENT =
  "get_deployments for this server_id and site_id with page_size 1 — the newest row's status is the answer";

const deploySiteTool: ToolDefinition = {
  name: "deploy_site",
  title: "Deploy site",
  description:
    "Deploys one Forge site: runs that site's deployment script on the live server. This CHANGES PRODUCTION INFRASTRUCTURE. Forge deploys asynchronously, so a successful call means the deployment was ACCEPTED — not that it ran, not that it finished, and not that it succeeded. This tool cannot tell you which. Call get_deployments for the same server_id and site_id with page_size 1 and read the newest row's status to find out.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
    site_id: z
      .string()
      .describe("Forge site id, exactly as returned by list_sites."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    // A second call is a second deployment, not a no-op repeat of the first.
    idempotentHint: false,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // The operator's write scope is NOT checked here. It is applied by the registry
    // in `./index.ts`, ahead of this handler, so that no write tool — this one or a
    // later one — can be written without it. Nothing below runs unless the write is
    // in scope.
    // Both segments are settled before anything is sent, exactly as on the read
    // path — and it matters more here, because the request they build is a write.
    const serverId = requirePathSegment(args["server_id"], "server_id");
    const siteId = requirePathSegment(args["site_id"], "site_id");
    const org = await ctx.org.slug();

    await sendWrite(
      "deploy_site",
      () =>
        // No body. The published operation declares none, and a tool that invented
        // one — a branch, a commit — would be sending a field Forge does not read
        // and this project cannot check.
        ctx.client.request<unknown>(
          "POST",
          `/orgs/${org}/servers/${serverId}/sites/${siteId}/deployments`,
        ),
      CONFIRM_DEPLOYMENT,
    );

    return acceptedForProcessing(
      { server_id: serverId, site_id: siteId },
      CONFIRM_DEPLOYMENT,
    );
  },
};

const resetDeploymentStateTool: ToolDefinition = {
  name: "reset_deployment_state",
  title: "Reset deployment state",
  description:
    "Resets one Forge site's deployment state, so a site wedged mid-deploy can deploy again. This CHANGES PRODUCTION INFRASTRUCTURE. Read before you reset: call get_deployments with page_size 1 first, and reset only when the newest row is deploying, pending or queued and its started_at is well past Forge's ten-minute deployment cap. Nothing here can tell you a reset is safe on a site that is not stuck. Forge resets asynchronously: ACCEPTED is not cleared — re-read get_deployments.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
    site_id: z
      .string()
      .describe("Forge site id, exactly as returned by list_sites."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    // Resetting twice looks harmless and is not: between the two calls the site may
    // have started a legitimate deployment, and the second reset lands on that one.
    idempotentHint: false,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // The operator's write scope is NOT checked here. It is applied by the registry
    // in `./index.ts`, ahead of this handler, so that no write tool — this one or a
    // later one — can be written without it. Nothing below runs unless the write is
    // in scope.
    const serverId = requirePathSegment(args["server_id"], "server_id");
    const siteId = requirePathSegment(args["site_id"], "site_id");
    const org = await ctx.org.slug();

    await sendWrite(
      "reset_deployment_state",
      () =>
        // DELETE, no body, against `…/deployments/status`. The published operation's
        // `summary` calls this "Update deployment state" and is simply wrong; its
        // `description` — the contract — reads "Reset the deployment state for the
        // site." The verb and the description agree, and this is built to them.
        ctx.client.request<unknown>(
          "DELETE",
          `/orgs/${org}/servers/${serverId}/sites/${siteId}/deployments/status`,
        ),
      CONFIRM_DEPLOYMENT,
    );

    return acceptedForProcessing(
      { server_id: serverId, site_id: siteId },
      CONFIRM_DEPLOYMENT,
    );
  },
};

const registered: ToolDefinition[] = [
  listServersTool,
  getServerTool,
  getServerStatusTool,
  listSitesTool,
  getSiteTool,
  getDeploymentsTool,
  getDeploymentScriptTool,
  deploySiteTool,
  resetDeploymentStateTool,
  rebootServerTool,
];

/**
 * Puts the operator's write scope in front of every tool that is not read-only.
 *
 * Here rather than inside each write handler, because a check a handler performs is
 * a check a handler can be written without. The three tools below were gated
 * correctly and a fourth, added later, would compile, register, list, pass every
 * inventory test its author updated — and write. `#42`'s own registry test would
 * have called it refused, because refusing while writes are off is all a tool has to
 * do to satisfy that; the ONE thing it would not have done is consult
 * `FORGE_WRITABLE_SITE_IDS`. Both tools `#13` adds are exactly that shape.
 *
 * So the gate is applied where the tool is registered, off the same machine-readable
 * `readOnlyHint` this file already treats as the read/write split, and the tool's own
 * `inputSchema` decides which allowlists it must satisfy — see `writeScopeRefusal`.
 * A write tool cannot opt out of it, and cannot be added without it, because it never
 * had a say in either. `src/index.ts` registers from `tools`, so this is the only
 * form of these handlers that is reachable.
 *
 * A read tool is returned untouched — not gated with a check that always passes, so
 * nothing about the read surface depends on this function being right.
 *
 * It also REFUSES TO REGISTER a write tool whose arguments it cannot scope, by
 * throwing while this module loads: the server does not start, and every suite that
 * imports the registry fails by name. That is deliberate fail-fast, and it is the
 * opposite of `src/org.ts`'s lazy resolution for a deliberate reason — an
 * organization lookup is lazy because Forge may be down, while a tool that spells
 * `site_id` as `siteId` is broken identically on every run and is fixed by editing
 * this repository. A tool that silently escapes the site allowlist must not be
 * registrable, and "must not" here means cannot. See `scopeVocabularyFault`.
 *
 * It also hands the gated handler a CAPABILITY, which is the half of this that a
 * read-only annotation used to escape. `withinWriteGate` runs the inner handler
 * inside an `AsyncLocalStorage` that `sendWrite` requires, so the gate is enforced at
 * the point of writing as well as at registration: a definition that annotates itself
 * `readOnlyHint: true` is still returned untouched — but its handler now cannot
 * complete a write, because it never received the capability. The capability is
 * issued in THIS tool's name and `sendWrite` compares it, so it is not delegable
 * either: a gated handler that calls another definition's handler does not lend it a
 * write, and the write it would have performed is refused rather than scoped by the
 * wrong tool's arguments. See the block above `withinWriteGate` in `./common.ts`.
 *
 * Exported so the suite can hand it a definition this repository does not contain
 * and watch it refuse; exporting it hands out no ungated anything, because all it
 * does is add the gate.
 */
export function withWriteScope(definition: ToolDefinition): ToolDefinition {
  if (definition.annotations.readOnlyHint === true) return frozen(definition);

  const { inputSchema, handler } = definition;
  const fault = scopeVocabularyFault(inputSchema);
  if (fault !== undefined) {
    throw new Error(
      `${definition.name} cannot be registered as a write tool: it ${fault}.`,
    );
  }

  return frozen({
    ...definition,
    handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
      const refused = writeScopeRefusal(inputSchema, args);
      if (refused) return refused;
      return withinWriteGate(definition.name, () => handler(args, ctx));
    },
  });
}

/**
 * Freeze the two objects a gated decision is read back out of, and the definition
 * holding them.
 *
 * The gate decides which allowlists apply to a tool ONCE, when this module loads,
 * from `scopeVocabularyFault(inputSchema)` — while `writeScopeRefusal` re-reads
 * `"site_id" in inputSchema` on every call. Those two reads are of the same object at
 * different times, so anything that edits it in between disarms the site allowlist
 * for a tool that was registered with it: `delete tools[7].inputSchema.site_id` was
 * enough to turn a refused out-of-allowlist write into a sent one. `annotations` has
 * the same shape of problem one layer out — it is what a host reads to decide whether
 * to demand confirmation, and what this module reads to decide what to gate.
 *
 * AS AN ATTACK THIS IS UNINTERESTING: code running in this process can call
 * `ctx.client.request` directly and meet no gate at all. As an accident it is
 * plausible, which is why it is closed — `tools` is this module's only data export,
 * and a host-filter or a schema-normalising layer written later would do exactly this
 * with nothing re-checking afterwards.
 *
 * The freeze is SHALLOW, which is the depth the problem has: both reads above are of
 * a key's presence on these objects, and `Object.freeze` is what makes adding,
 * removing or replacing a key throw in a module (ESM is always strict). What is
 * deliberately not frozen is everything BELOW them — the `ZodType` values, their
 * internal defs, the handler closure. Freezing those would reach into another
 * library's objects to no end: nothing here reads them, and a zod schema mutated
 * internally cannot change which allowlist applies, because that is decided by the
 * key's presence and not by what the key holds.
 *
 * @param definition The definition to seal, gated or read-only.
 * @returns The same object, frozen.
 */
function frozen(definition: ToolDefinition): ToolDefinition {
  Object.freeze(definition.inputSchema);
  Object.freeze(definition.annotations);
  return Object.freeze(definition);
}

/**
 * Every tool this server registers, gated, sealed, and in the order above.
 *
 * `readonly` and frozen: the array is the module's only data export, so the same
 * accident `frozen` closes on one definition — a later layer rewriting what it was
 * handed — is closed on the list as well. Replacing an entry, pushing a tool onto the
 * end or splicing one out all throw rather than change what this server will do.
 */
export const tools: readonly ToolDefinition[] = Object.freeze(
  registered.map(withWriteScope),
);
