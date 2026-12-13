// Client for the Yerminal local bridge: line-delimited JSON over a named pipe (Windows)
// or a Unix socket (Linux). One connection per call: hello, then the request, then close.

import net from "node:net";
import path from "node:path";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_TIMEOUT_MS = 10_000;
/** add_app waits for the user (Yerminal's approval window gives up after 60 s). */
export const ADD_APP_TIMEOUT_MS = 90_000;

export interface AppInfo {
  id: string;
  name: string;
  kind: string;
  args?: string;
  exe_name?: string;
}

export interface AddAppParams {
  kind: "exe" | "web";
  name: string;
  target: string;
  args?: string[];
}

export interface HelloResult {
  protocol: number;
  app_version?: string;
  methods: string[];
}

/** Error from the bridge (code from the protocol) or from the client side. */
export class BridgeError extends Error {
  readonly code: string;
  readonly data: Record<string, unknown>;
  constructor(code: string, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.data = data;
  }
}

/** Client-side codes, next to the protocol's own codes. */
export const NOT_RUNNING = "not_running";
export const TIMEOUT = "timeout";
export const CONNECTION_CLOSED = "connection_closed";
export const METHOD_UNAVAILABLE = "method_unavailable";

/** `\\.\pipe\yerminal-bridge-<user>`; characters outside `[A-Za-z0-9._-]` become `_`. */
export function pipeName(user: string): string {
  let safe = user.replace(/[^A-Za-z0-9._-]/g, "_");
  if (safe === "") safe = "user";
  return `\\\\.\\pipe\\yerminal-bridge-${safe}`;
}

/** The bridge endpoint for this platform, or null when there is none. */
export function defaultEndpoint(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "win32") return pipeName(env.USERNAME ?? "");
  const dir = env.XDG_RUNTIME_DIR;
  if (!dir) return null;
  return path.posix.join(dir, "yerminal", "bridge.sock");
}

export interface CallOptions {
  /** Pipe name or socket path. Defaults to {@link defaultEndpoint}. */
  endpoint?: string | null;
  /** Shown to the user in Yerminal's approval window. */
  client: string;
  clientVersion: string;
  /** Overall deadline for connect, hello and the request. */
  timeoutMs?: number;
}

const CONNECT_ERRORS = new Set(["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET", "EACCES", "EBUSY"]);

/**
 * Opens a connection, performs the hello handshake, sends one request and returns its result.
 * Throws {@link BridgeError} on any failure.
 */
export async function callBridge(method: string, params: unknown, opts: CallOptions): Promise<unknown> {
  const endpoint = opts.endpoint === undefined ? defaultEndpoint() : opts.endpoint;
  if (!endpoint) {
    throw new BridgeError(NOT_RUNNING, "No bridge endpoint on this system.");
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<unknown>((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    socket.setEncoding("utf8");
    let buffer = "";
    let connected = false;
    let settled = false;
    let nextId = 1;
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    // Replies that arrived before their request was registered, kept by id.
    const early = new Map<number, Record<string, unknown>>();

    const finish = (err: BridgeError | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new BridgeError(TIMEOUT, `Yerminal did not answer within ${Math.round(timeoutMs / 1000)} s.`));
    }, timeoutMs);

    const send = (m: string, p: unknown): Promise<Record<string, unknown>> => {
      const id = nextId++;
      return new Promise((res) => {
        const ready = early.get(id);
        if (ready) {
          early.delete(id);
          res(ready);
          return;
        }
        pending.set(id, res);
        const req: Record<string, unknown> = { id, method: m };
        if (p !== undefined) req.params = p;
        socket.write(JSON.stringify(req) + "\n");
      });
    };

    const handleLine = (line: string) => {
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim() === "") return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        finish(new BridgeError("bad_response", "Yerminal sent a reply that is not valid JSON."));
        return;
      }
      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
        finish(new BridgeError("bad_response", "Yerminal sent an unexpected reply."));
        return;
      }
      const obj = msg as Record<string, unknown>;
      const id = obj.id;
      if (typeof id === "number" && pending.has(id)) {
        const res = pending.get(id)!;
        pending.delete(id);
        res(obj);
        return;
      }
      if (typeof id === "number" && id >= nextId) {
        early.set(id, obj);
        return;
      }
      // id null: a connection-level error (e.g. line_too_long). Fail the call.
      if (obj.error) {
        finish(toBridgeError(obj.error));
      }
    };

    socket.on("connect", () => {
      connected = true;
      void (async () => {
        const hello = await send("hello", {
          protocol: PROTOCOL_VERSION,
          client: opts.client,
          client_version: opts.clientVersion,
        });
        if (hello.error) return finish(toBridgeError(hello.error));
        const result = (hello.result ?? {}) as Partial<HelloResult>;
        const methods = Array.isArray(result.methods) ? result.methods : [];
        if (!methods.includes(method)) {
          return finish(
            new BridgeError(METHOD_UNAVAILABLE, `This Yerminal version does not offer "${method}".`, {
              app_version: result.app_version,
            }),
          );
        }
        const reply = await send(method, params);
        if (reply.error) return finish(toBridgeError(reply.error));
        finish(null, reply.result);
      })();
    });

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while (!settled && (nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    });

    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (!connected && err.code && CONNECT_ERRORS.has(err.code)) {
        finish(new BridgeError(NOT_RUNNING, "Yerminal is not running.", { cause: err.code }));
      } else if (!connected) {
        finish(new BridgeError(NOT_RUNNING, `Could not reach Yerminal (${err.code ?? err.message}).`));
      } else {
        finish(new BridgeError(CONNECTION_CLOSED, `Connection to Yerminal failed (${err.code ?? err.message}).`));
      }
    });

    socket.on("close", () => {
      finish(new BridgeError(CONNECTION_CLOSED, "Yerminal closed the connection before answering."));
    });
  });
}

function toBridgeError(raw: unknown): BridgeError {
  if (typeof raw !== "object" || raw === null) return new BridgeError("unknown", String(raw));
  const { code, message, ...rest } = raw as Record<string, unknown>;
  return new BridgeError(
    typeof code === "string" ? code : "unknown",
    typeof message === "string" ? message : "Unknown error.",
    rest,
  );
}

export async function listApps(opts: CallOptions): Promise<AppInfo[]> {
  const result = (await callBridge("list_apps", {}, opts)) as { apps?: unknown };
  return Array.isArray(result?.apps) ? (result.apps as AppInfo[]) : [];
}

export async function addApp(params: AddAppParams, opts: CallOptions): Promise<AppInfo | undefined> {
  const p: Record<string, unknown> = { kind: params.kind, name: params.name, target: params.target };
  if (params.args !== undefined) p.args = params.args;
  const result = (await callBridge("add_app", p, { ...opts, timeoutMs: opts.timeoutMs ?? ADD_APP_TIMEOUT_MS })) as {
    app?: AppInfo;
  };
  return result?.app;
}
