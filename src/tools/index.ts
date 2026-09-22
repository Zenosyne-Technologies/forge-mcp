import { z, type ZodRawShape } from "zod";
import type { ForgeClient } from "../client.js";
import type { OrganizationResolver } from "../org.js";
import { ForgeError } from "../errors.js";
import {
  acceptedForProcessing,
  appliedSynchronously,
  argumentValue,
  MAX_SENT_SCRIPT_BYTES,
  pathArgument,
  scopeVocabularyFault,
  scriptByteLength,
  sendableScriptContent,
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
 * to. Within the writes, the two that ACT on a deployment come first and sit next to
 * each other, because the same read — get_deployments with a page size of one — both
 * precedes a reset and resolves either of them. The two that CONFIGURE the next
 * deployment follow: update_deployment_script decides what a deploy runs, and
 * set_push_to_deploy decides what starts one, so they are read back by different
 * tools (get_deployment_script and get_site) than the two above them. The reboot sits
 * last because it is the coarsest thing on this list: it takes down every site on the
 * box, not one site's deployment.
 */
/* ----------------------------------------------------------- the write surface
 *
 * The five tools that change production infrastructure are DEFINED HERE, in the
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
    const serverId = pathArgument(args, "server_id");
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
    const serverId = pathArgument(args, "server_id");
    const siteId = pathArgument(args, "site_id");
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
    const serverId = pathArgument(args, "server_id");
    const siteId = pathArgument(args, "site_id");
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

/**
 * How a caller finds out what the site's deployment script now says.
 *
 * `get_deployment_script`, the read this write's own description sends a caller to
 * BEFORE writing: the same tool answers "what is there now" both times, which is why
 * one constant serves as the read-before-write direction and the read-back.
 */
const CONFIRM_SCRIPT =
  "get_deployment_script for this server_id and site_id — it returns the script that will run on the next deploy";

/** The three states `auto_source` can be in, as `wrote` reports them. */
const AUTO_SOURCE_STATES = {
  omitted: "omitted — no auto_source field was sent",
  null: "null — sent explicitly as null",
  true: "true — sent explicitly",
  false: "false — sent explicitly",
} as const;

/** The request body for a script write, beside the description of what it sent. */
interface ScriptWrite {
  body: { content: string; auto_source?: boolean | null };
  wrote: Record<string, string | number | boolean>;
}

/**
 * Builds the one request body in this server that carries a caller's own values, and
 * describes exactly what it put there.
 *
 * Every field is read through `argumentValue`, so an `auto_source` or a `content`
 * planted on `Object.prototype` cannot add a field to a production write that no
 * caller supplied — the same own-property rule `pathArgument` applies to the ids.
 *
 * TWO CALLER VALUES REACH THE WIRE HERE AND NO OTHERS. `content` is a string, bounded
 * in bytes and otherwise untouched (`sendableScriptContent`), and `auto_source` is a
 * boolean or a literal null, rejected if it is anything else — so no caller-chosen
 * KEY and no caller-chosen SHAPE can enter the body, only those two values under
 * those two names. Nothing is spread, merged or copied from `args`.
 *
 * `auto_source` KEEPS THREE STATES, which is the whole reason this reads presence
 * rather than truthiness. Omitted means the key is absent from the body; an explicit
 * `null` means the key is present and null. Collapsing the first into the second
 * would send a field the caller never wrote, and what Forge does with an explicit
 * null is not something this server can infer: the operation's description is empty
 * apart from its processing mode, so the schema is all the API says.
 *
 * @param args the arguments as the model sent them
 * @returns the body to send, and the record of what it carries
 * @throws ForgeError before any request exists — so nothing is sent — when `content`
 *   is absent, not a string or over the byte bound, or when `auto_source` was
 *   supplied as something other than a boolean or null
 */
function scriptWrite(args: Record<string, unknown>): ScriptWrite {
  // Byte-exact: this is the same string the caller sent, and it is placed in the
  // body below without passing through anything else.
  const content = sendableScriptContent(argumentValue(args, "content"));
  const autoSource = argumentValue(args, "auto_source");

  if (
    autoSource !== undefined &&
    autoSource !== null &&
    typeof autoSource !== "boolean"
  ) {
    throw new ForgeError(
      "auto_source is neither a boolean nor null. It says whether Forge loads the site's .env before running the script, so it is true, false, or an explicit null — the string \"true\" is not true here. Nothing was sent to Forge and the deployment script is unchanged. Omit the argument entirely to send no auto_source field at all.",
    );
  }

  // Bytes and lines, and no third measurement. `content_bytes` is the number the
  // bound is expressed in and the number a refusal would have quoted, and it is exact
  // for any text; `content_lines` says what shape the script is. A `content_characters`
  // sat here and was `String.length` — UTF-16 code units, which is 7 for "echo 👍" and
  // more still for a joined emoji sequence. Descriptive, never a control, and beside
  // an exact byte count it answered no question a caller has, so it is gone rather
  // than renamed to the thing it actually measured.
  const wrote: Record<string, string | number | boolean> = {
    content_bytes: scriptByteLength(content),
    content_lines: content.split("\n").length,
    // A constant, because there is no branch above that could make it false: the
    // string in the body is the string the caller supplied. It is stated in the
    // result because a caller who has read a truncation note on get_deployment_script
    // has every reason to ask whether the write did the same thing.
    content_sent_verbatim: true,
    auto_source:
      autoSource === undefined
        ? AUTO_SOURCE_STATES.omitted
        : autoSource === null
          ? AUTO_SOURCE_STATES.null
          : autoSource
            ? AUTO_SOURCE_STATES.true
            : AUTO_SOURCE_STATES.false,
  };

  // The key is added only when the caller supplied the argument. `undefined` under a
  // present key would serialise to nothing here, but it would also be one edit away
  // from a `null` nobody asked for, so the absent state is an absent key.
  return autoSource === undefined
    ? { body: { content }, wrote }
    : { body: { content, auto_source: autoSource }, wrote };
}

/**
 * Deliberately NOT a tour of `set_push_to_deploy`.
 *
 * It is true that push-to-deploy may already be on, and that a script written now can
 * then run on the next push with no `deploy_site` call — and it was considered for
 * this description. It is not here, for three reasons.
 *
 * Nothing below is falsified by it. This description says the next deployment runs
 * what you send; it never said the caller decides when that deployment happens, and
 * it never promised a `deploy_site` call stands between the write and the run. So the
 * omission leaves no wrong sentence to correct, only a further fact.
 *
 * The fact's home is the tool that installs the trigger, where it is stated — the
 * authority moves at `set_push_to_deploy`, not here, and a composition described from
 * both ends is a composition that drifts at one of them.
 *
 * And this description is already full. Its one unenforceable instruction is "read
 * `get_deployment_script` FIRST", which is what stops a replacement clobbering a
 * script nobody read; a second read-first direction pointing at `get_site` would
 * compete with it for a caller's attention rather than add to it. There is also no
 * room: at 485 of the 500 characters the suite allows, it would not fit without
 * cutting the byte-exactness, the cap, the refusal-not-truncation rule or the
 * synchronous-not-accepted rule, each of which prevents a specific wrong report.
 */
const updateDeploymentScriptTool: ToolDefinition = {
  name: "update_deployment_script",
  title: "Update deployment script",
  description: `Replaces the shell script Forge runs when this site deploys. This CHANGES PRODUCTION INFRASTRUCTURE: the next deployment runs what you send, and the script it replaces is gone. Read get_deployment_script FIRST and edit what it returns — this replaces the whole script, it never appends, and nothing here checks that you read it. content is sent byte-for-byte, capped at ${MAX_SENT_SCRIPT_BYTES} bytes; a longer script is refused, never truncated. Forge applies this write synchronously: done, not queued.`,
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
    site_id: z
      .string()
      .describe("Forge site id, exactly as returned by list_sites."),
    content: z
      .string()
      .describe(
        `The ENTIRE deployment script, as shell text. It REPLACES the current script rather than adding to it, and is sent byte-for-byte: no trimming, no re-indenting, no normalisation. At most ${MAX_SENT_SCRIPT_BYTES} bytes of UTF-8 — a longer one is refused and nothing is sent, because a truncated deployment script still runs. Get the current one from get_deployment_script and send back the whole of what should run.`,
      ),
    auto_source: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Whether Forge loads the site's .env before running the script. Omit it to send no auto_source field at all; pass null to send an explicit null. Omitting it and sending null are different requests, and this tool does not turn one into the other.",
      ),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    // Not idempotent, for `reset_deployment_state`'s reason rather than for
    // `deploy_site`'s: sending the same script twice does leave the same script in
    // place, but between the two calls somebody may have changed it legitimately,
    // and the second call silently reverts their change. A repeat is only a no-op if
    // nothing else touched the site, which is exactly what this cannot know.
    idempotentHint: false,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // The operator's write scope is NOT checked here. It is applied by the registry
    // in `./index.ts`, ahead of this handler, so that no write tool — this one or a
    // later one — can be written without it. Nothing below runs unless the write is
    // in scope.
    const serverId = pathArgument(args, "server_id");
    const siteId = pathArgument(args, "site_id");
    // Before the organization lookup, so a refused body costs no request at all —
    // and so an over-long script is refused rather than shortened.
    const { body, wrote } = scriptWrite(args);
    const org = await ctx.org.slug();

    await sendWrite(
      "update_deployment_script",
      () =>
        ctx.client.request<unknown>(
          "PUT",
          `/orgs/${org}/servers/${serverId}/sites/${siteId}/deployments/script`,
          body,
        ),
      CONFIRM_SCRIPT,
    );

    // Published `sync`: the one write on this server that is an outcome rather than
    // an acceptance. That is a property of the endpoint, not of the exchange above —
    // nothing here saw a status, and `APPLIED_SYNCHRONOUSLY_LABEL` says so rather
    // than naming one. `wrote` describes the request; nothing is read out of the
    // response.
    return appliedSynchronously(
      { server_id: serverId, site_id: siteId },
      wrote,
      CONFIRM_SCRIPT,
    );
  },
};

/**
 * How a caller finds out whether push-to-deploy is now on, and what to expect.
 *
 * One sentence per direction rather than one for both, because the acceptance itself
 * cannot say which was asked for: `AcceptedWriteResult` carries the addressed ids and
 * fixed text, and the direction travels in the HTTP method alone. `confirm_with` is
 * where an instruction to the reader belongs, so it is where the requested end state
 * is named — "check it now reads true" is a different check from "check it now reads
 * false", and a model that re-reads the site needs to know which one it is making.
 */
const CONFIRM_PUSH_TO_DEPLOY = {
  on: "get_site for this site_id — its quick_deploy field is the answer, and it reads true once Forge has turned push-to-deploy on",
  off: "get_site for this site_id — its quick_deploy field is the answer, and it reads false once Forge has turned push-to-deploy off",
} as const;

/**
 * The end state the caller asked for, as a literal boolean and nothing else.
 *
 * Read through `argumentValue`, and compared by TYPE rather than for truthiness. This
 * one argument decides between a POST and a DELETE, so every non-boolean value a
 * truthiness test would accept is a direction nobody chose: the string `"false"` is
 * truthy and would ENABLE push-to-deploy on a call that plainly asked to disable it,
 * `0` would disable it, and an `Object.prototype.enabled` would pick the direction for
 * a caller who named none. There is no default for the same reason — a tool that
 * guesses which way to go when it was not told is a toggle wearing an argument's name.
 *
 * @param args the arguments as the model sent them
 * @returns the end state, `true` to enable and `false` to disable
 * @throws ForgeError when the caller supplied no boolean, before anything is sent
 */
function pushToDeployEndState(args: Record<string, unknown>): boolean {
  const enabled = argumentValue(args, "enabled");
  if (typeof enabled !== "boolean") {
    throw new ForgeError(
      'enabled is missing or is not a boolean. It states the end state you want — true turns push-to-deploy on, false turns it off — and it is the only thing that decides between them, so it must be a literal true or false: the string "false" is not false here, and there is no default direction to fall back on. Nothing was sent to Forge and this site\'s push-to-deploy setting is unchanged. Read get_site first if you need to know what it is set to now.',
    );
  }
  return enabled;
}

/**
 * The one write on this server that hands the next deployment to somebody else.
 *
 * The other four are bounded acts: a deploy runs, a reboot completes, a state clears,
 * a script is replaced, and each one's effect ends when the act ends. This one
 * installs a STANDING TRIGGER. Turning push-to-deploy on moves the ability to run
 * this site's deployment script from whoever holds the Forge token to whoever can
 * push to the deployed branch — no human step in between, and no expiry. So the
 * description leads with what that does to AUTHORITY rather than with the mechanism:
 * "Forge deploys on every push" is true and is the smaller half of it.
 *
 * `FORGE_WRITABLE_SITE_IDS` constrains which site may receive this setting. It
 * constrains nothing that happens afterwards, because afterwards there is no call
 * through this server to constrain.
 *
 * The composition with `update_deployment_script` follows from that and is stated
 * here, once, on the tool that installs the trigger: that tool writes what a deploy
 * runs, this one decides what starts one. Its own description is not a tour of this
 * one — see the block above it for why.
 */
const setPushToDeployTool: ToolDefinition = {
  name: "set_push_to_deploy",
  title: "Set push-to-deploy",
  description:
    "Turns push-to-deploy on or off for one Forge site. This CHANGES PRODUCTION INFRASTRUCTURE. Turning it on DELEGATES DEPLOYMENT: anyone who can push to the deployed branch can run this site's deployment script, with no further approval and no expiry. Turning it off withdraws that. enabled is the end state — true turns it on, false turns it off — and there is no toggle. Both directions are asynchronous: a call means ACCEPTED, not that it took effect. Read get_site and check quick_deploy.",
  inputSchema: {
    server_id: z
      .string()
      .describe("Forge server id, exactly as returned by list_servers."),
    site_id: z
      .string()
      .describe("Forge site id, exactly as returned by list_sites."),
    enabled: z
      .boolean()
      .describe(
        "The end state, not a change: true turns push-to-deploy on, false turns it off. Required, and it must be a literal true or false — this tool never toggles and never guesses a direction.",
      ),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    // Asking for the same end state twice does not leave the site in a different
    // state than asking once — but between the two calls somebody may have set it
    // the other way deliberately, and the second call silently undoes that. Same
    // reasoning as `reset_deployment_state`: a repeat is a no-op only if nothing
    // else touched the site, which is precisely what this cannot know.
    idempotentHint: false,
  },
  handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
    // The operator's write scope is NOT checked here. It is applied by the registry
    // in `./index.ts`, ahead of this handler, so that no write tool — this one or a
    // later one — can be written without it. Nothing below runs unless the write is
    // in scope.
    const serverId = pathArgument(args, "server_id");
    const siteId = pathArgument(args, "site_id");
    const enabled = pushToDeployEndState(args);
    const org = await ctx.org.slug();
    const confirm_with = enabled
      ? CONFIRM_PUSH_TO_DEPLOY.on
      : CONFIRM_PUSH_TO_DEPLOY.off;

    await sendWrite(
      "set_push_to_deploy",
      () =>
        // The direction is carried by the METHOD and by nothing else. Both published
        // operations declare no request body, so neither branch sends one — a
        // `{ enabled }` body would be a field Forge does not read, on a path whose
        // verb already said which way this goes.
        ctx.client.request<unknown>(
          enabled ? "POST" : "DELETE",
          `/orgs/${org}/servers/${serverId}/sites/${siteId}/deployments/push-to-deploy`,
        ),
      confirm_with,
    );

    return acceptedForProcessing(
      { server_id: serverId, site_id: siteId },
      confirm_with,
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
  updateDeploymentScriptTool,
  setPushToDeployTool,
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
