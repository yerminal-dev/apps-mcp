// MCP tool definitions and the mapping from bridge errors to text for the model.

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import {
  addApp,
  BridgeError,
  CONNECTION_CLOSED,
  listApps,
  METHOD_UNAVAILABLE,
  NOT_RUNNING,
  TIMEOUT,
  type AppInfo,
  type CallOptions,
} from "./bridge-client.js";
import { PACKAGE_NAME, SERVER_NAME, VERSION } from "./version.js";

export const NOT_RUNNING_TEXT = "Yerminal is not running. Open Yerminal and try again.";

/** Added to every add_app failure: the approval window is the only way an app may be added. */
export const NO_WORKAROUND_TEXT =
  "Do not add the app any other way (never edit Yerminal's files or settings); tell the user it was not added.";

export function formatApps(apps: AppInfo[]): string {
  if (apps.length === 0) return "Yerminal's app panel is empty.";
  const lines = apps.map((a) => `- ${a.name} (kind: ${a.kind}, id: ${a.id})`);
  return `Apps in Yerminal's panel (${apps.length}):\n${lines.join("\n")}`;
}

/** Turns any failure into a clear sentence for the model. */
export function errorText(err: unknown, name?: string): string {
  if (!(err instanceof BridgeError)) {
    return `Unexpected error talking to Yerminal: ${err instanceof Error ? err.message : String(err)}`;
  }
  const label = name ? `"${name}"` : "the app";
  switch (err.code) {
    case NOT_RUNNING:
      return NOT_RUNNING_TEXT;
    case "rejected":
      if (err.data.reason === "timeout") {
        return `Nobody answered Yerminal's approval window within 60 seconds, so ${label} was not added. Ask the user to watch for the Yerminal approval window, then try again.`;
      }
      return `The user declined adding ${label} in Yerminal. Nothing was added. Do not retry unless the user asks.`;
    case "busy":
      return "Another add request is already waiting for approval in Yerminal. Wait until the user answers it, then try again.";
    case "duplicate":
      return `${label} is already in Yerminal's app panel (same executable or address). Nothing was added.`;
    case "unsupported_platform":
      return "Yerminal cannot add apps on this platform yet. Adding apps works on Windows only for now.";
    case "protocol_mismatch": {
      const proto = typeof err.data.protocol === "number" ? ` (Yerminal speaks bridge protocol ${err.data.protocol})` : "";
      if (err.data.update === "yerminal") {
        return `Yerminal is older than this MCP server${proto}. Update Yerminal, then try again.`;
      }
      return `This MCP server (${PACKAGE_NAME} ${VERSION}) is older than Yerminal${proto}. Update it: use "npx -y ${PACKAGE_NAME}@latest" in the MCP configuration.`;
    }
    case "bad_request":
      return `Yerminal refused the request: ${err.message}`;
    case METHOD_UNAVAILABLE:
      return `${err.message} Update Yerminal to use this tool.`;
    case TIMEOUT:
      return `${err.message} Make sure Yerminal is responsive and try again.`;
    case CONNECTION_CLOSED:
      return `${err.message} Try again.`;
    default:
      return `Yerminal returned an error (${err.code}): ${err.message}`;
  }
}

const LIST_DESCRIPTION = [
  "List the apps in Yerminal's app panel (dock): name, kind (builtin, custom = executable, web) and id.",
  "Yerminal is a separate desktop workspace app, not Windows Terminal. This tool reads only Yerminal's panel; it does not read or change Windows Terminal.",
  "Requires Yerminal to be running.",
].join(" ");

const ADD_DESCRIPTION = [
  "Add an app to Yerminal's app panel (dock). Yerminal is a separate desktop workspace app, not Windows Terminal: this tool manages only Yerminal's panel.",
  "Adding requires the user's click: every add must be approved in a window that Yerminal opens, and the call waits up to about 60 seconds for that answer. Tell the user to look for the Yerminal approval window.",
  "Nothing is launched or installed: approval only saves a panel entry.",
  'kind "exe": target must be the absolute path of an existing local .exe file (Windows only for now). Find the real path first with your own shell tools (for example `where`, the registry App Paths, or the target of a Start Menu shortcut) instead of guessing.',
  'kind "web": target is an http or https URL; args are not allowed.',
  "Call list_apps first to avoid duplicates.",
  "This tool is the only allowed way to add an app. Never edit Yerminal's or Windows Terminal's settings files to add an app, not even when this tool fails or times out.",
].join(" ");

export interface ServerOptions {
  /** Overrides the bridge endpoint (tests). */
  endpoint?: string | null;
}

export function createServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });

  const callOptions = (): CallOptions => {
    const info = server.server.getClientVersion();
    return {
      endpoint: options.endpoint,
      client: info?.name || "yerminal-apps-mcp",
      clientVersion: info?.version || VERSION,
    };
  };

  server.registerTool(
    "list_apps",
    {
      title: "List Yerminal apps",
      description: LIST_DESCRIPTION,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const apps = await listApps(callOptions());
        return { content: [{ type: "text", text: formatApps(apps) }] };
      } catch (err) {
        return { content: [{ type: "text", text: errorText(err) }], isError: true };
      }
    },
  );

  server.registerTool(
    "add_app",
    {
      title: "Add an app to Yerminal",
      description: ADD_DESCRIPTION,
      inputSchema: z.object({
        kind: z.enum(["exe", "web"]).describe('"exe" for a local executable, "web" for a web address.'),
        name: z.string().describe("Display name in the panel."),
        target: z
          .string()
          .min(1)
          .describe("exe: absolute path of an existing .exe file. web: http or https URL."),
        args: z
          .array(z.string())
          .optional()
          .describe("Command-line arguments, exe only. Omit for web apps."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ kind, name, target, args }) => {
      try {
        const app = await addApp({ kind, name, target, args }, callOptions());
        return { content: [{ type: "text", text: `Added ${app?.name || name} to Yerminal.` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `${errorText(err, name)} ${NO_WORKAROUND_TEXT}` }], isError: true };
      }
    },
  );

  return server;
}
