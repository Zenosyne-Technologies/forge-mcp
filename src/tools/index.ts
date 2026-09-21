import type { ZodRawShape } from "zod";
import type { ForgeClient } from "../client.js";
import type { OrganizationResolver } from "../org.js";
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
export const tools: ToolDefinition[] = [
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
