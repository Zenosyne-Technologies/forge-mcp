import type { ZodRawShape } from "zod";
import type { ForgeClient } from "../client.js";
import type { OrganizationResolver } from "../org.js";
import { writeScopeRefusal } from "./common.js";
import {
  getServerStatusTool,
  getServerTool,
  listServersTool,
  rebootServerTool,
} from "./servers.js";
import {
  deploySiteTool,
  getDeploymentScriptTool,
  getDeploymentsTool,
  getSiteTool,
  listSitesTool,
  resetDeploymentStateTool,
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
 */
function withWriteScope(definition: ToolDefinition): ToolDefinition {
  if (definition.annotations.readOnlyHint === true) return definition;

  const { inputSchema, handler } = definition;
  return {
    ...definition,
    handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
      const refused = writeScopeRefusal(inputSchema, args);
      if (refused) return refused;
      return handler(args, ctx);
    },
  };
}

export const tools: ToolDefinition[] = registered.map(withWriteScope);
