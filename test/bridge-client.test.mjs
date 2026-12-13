import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { readFileSync } from "node:fs";
import {
  addApp,
  BridgeError,
  callBridge,
  defaultEndpoint,
  listApps,
  pipeName,
} from "../dist/bridge-client.js";
import { errorText, formatApps, NOT_RUNNING_TEXT } from "../dist/tools.js";
import { VERSION } from "../dist/version.js";

let counter = 0;
function tempEndpoint() {
  const tag = `${process.pid}-${Date.now()}-${counter++}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\yerminal-apps-mcp-test-${tag}`;
  return path.join(os.tmpdir(), `yam-${tag}.sock`);
}

const APPS = [
  { id: "terminal", name: "Terminal", kind: "builtin", args: "", exe_name: "" },
  { id: "custom-1", name: "Notepad", kind: "custom", args: "--flag", exe_name: "notepad.exe" },
];

/**
 * Fake bridge. `handle(req, conn)` returns a reply object (without id), or null for no reply.
 * `write(conn, text)` lets a handler control the raw framing. Records every request.
 */
async function fakeBridge(handle, { methods = ["add_app", "list_apps"], protocol = 1 } = {}) {
  const endpoint = tempEndpoint();
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.setEncoding("utf8");
    let buf = "";
    let helloDone = false;
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line);
        requests.push(req);
        const conn = { sock, write: (t) => sock.write(t) };
        if (req.method === "hello" && !helloDone) {
          helloDone = true;
          if (req.params.protocol !== protocol) {
            sock.end(
              JSON.stringify({
                id: req.id,
                error: {
                  code: "protocol_mismatch",
                  message: "mismatch",
                  update: req.params.protocol > protocol ? "yerminal" : "mcp",
                  protocol,
                },
              }) + "\n",
            );
            return;
          }
          sock.write(JSON.stringify({ id: req.id, result: { protocol, app_version: "9.9.9", methods } }) + "\n");
          continue;
        }
        const reply = handle(req, conn);
        if (reply) sock.write(JSON.stringify({ id: req.id, ...reply }) + "\n");
      }
    });
  });
  await new Promise((res) => server.listen(endpoint, res));
  return {
    endpoint,
    requests,
    close: () =>
      new Promise((res) => {
        for (const s of sockets) s.destroy();
        server.close(() => res());
      }),
  };
}

const opts = (endpoint, extra = {}) => ({ endpoint, client: "test-client", clientVersion: "1.0.0", ...extra });

async function bridgeError(promise) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof BridgeError, `expected BridgeError, got ${e}`);
    return e;
  }
  assert.fail("expected the call to fail");
}

test("pipe name and endpoint follow the protocol", () => {
  assert.equal(pipeName("Jane Doe"), "\\\\.\\pipe\\yerminal-bridge-Jane_Doe");
  assert.equal(pipeName("a.b_c-d9"), "\\\\.\\pipe\\yerminal-bridge-a.b_c-d9");
  assert.equal(pipeName("ü"), "\\\\.\\pipe\\yerminal-bridge-_");
  assert.equal(pipeName(""), "\\\\.\\pipe\\yerminal-bridge-user");
  assert.equal(defaultEndpoint("win32", { USERNAME: "bob" }), "\\\\.\\pipe\\yerminal-bridge-bob");
  assert.equal(defaultEndpoint("linux", { XDG_RUNTIME_DIR: "/run/user/1000" }), "/run/user/1000/yerminal/bridge.sock");
  assert.equal(defaultEndpoint("linux", {}), null);
});

test("version constant matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
  assert.equal(pkg.name, "@yerminal/apps-mcp");
});

test("handshake sends hello first with protocol, client and version", async () => {
  const fb = await fakeBridge(() => ({ result: { apps: APPS } }));
  try {
    await listApps(opts(fb.endpoint));
    assert.equal(fb.requests[0].method, "hello");
    assert.deepEqual(fb.requests[0].params, { protocol: 1, client: "test-client", client_version: "1.0.0" });
    assert.equal(fb.requests[1].method, "list_apps");
    assert.notEqual(fb.requests[0].id, fb.requests[1].id);
  } finally {
    await fb.close();
  }
});

test("list_apps returns the apps", async () => {
  const fb = await fakeBridge(() => ({ result: { apps: APPS } }));
  try {
    const apps = await listApps(opts(fb.endpoint));
    assert.deepEqual(apps, APPS);
    const text = formatApps(apps);
    assert.match(text, /Notepad \(kind: custom, id: custom-1\)/);
    assert.equal(formatApps([]), "Yerminal's app panel is empty.");
  } finally {
    await fb.close();
  }
});

test("add_app sends params and returns the saved app", async () => {
  const saved = { id: "custom-3", name: "Notepad", kind: "custom", args: "notes.txt", exe_name: "notepad.exe" };
  const fb = await fakeBridge(() => ({ result: { app: saved } }));
  try {
    const app = await addApp(
      { kind: "exe", name: "Notepad", target: "C:\\Windows\\notepad.exe", args: ["notes.txt"] },
      opts(fb.endpoint),
    );
    assert.deepEqual(app, saved);
    assert.deepEqual(fb.requests[1], {
      id: fb.requests[1].id,
      method: "add_app",
      params: { kind: "exe", name: "Notepad", target: "C:\\Windows\\notepad.exe", args: ["notes.txt"] },
    });
    // args omitted when not given (web apps take none)
    await addApp({ kind: "web", name: "Docs", target: "https://example.com" }, opts(fb.endpoint));
    assert.equal("args" in fb.requests[3].params, false);
  } finally {
    await fb.close();
  }
});

test("protocol_mismatch carries which side to update", async () => {
  const fbOld = await fakeBridge(() => null, { protocol: 2 });
  try {
    const e = await bridgeError(listApps(opts(fbOld.endpoint)));
    assert.equal(e.code, "protocol_mismatch");
    assert.equal(e.data.update, "mcp");
    assert.match(errorText(e), /older than Yerminal.*protocol 2.*@latest/);
  } finally {
    await fbOld.close();
  }
  const fbNew = await fakeBridge(() => null, { protocol: 0 });
  try {
    const e = await bridgeError(listApps(opts(fbNew.endpoint)));
    assert.equal(e.data.update, "yerminal");
    assert.match(errorText(e), /Update Yerminal/);
  } finally {
    await fbNew.close();
  }
});

const errorCases = [
  [{ code: "rejected", message: "x", reason: "cancelled" }, /declined adding "App"/],
  [{ code: "rejected", message: "x", reason: "timeout" }, /within 60 seconds/],
  [{ code: "busy", message: "x" }, /already waiting for approval/],
  [{ code: "duplicate", message: "x" }, /"App" is already in Yerminal's app panel/],
  [{ code: "unsupported_platform", message: "x" }, /Windows only/],
  [{ code: "bad_request", message: "target must be an absolute path" }, /refused the request: target must be an absolute path/],
  [{ code: "internal_error", message: "boom" }, /error \(internal_error\): boom/],
];

for (const [error, pattern] of errorCases) {
  test(`add_app maps ${error.code}${error.reason ? `/${error.reason}` : ""}`, async () => {
    const fb = await fakeBridge(() => ({ error }));
    try {
      const e = await bridgeError(addApp({ kind: "web", name: "App", target: "https://a.example" }, opts(fb.endpoint)));
      assert.equal(e.code, error.code);
      if (error.reason) assert.equal(e.data.reason, error.reason);
      assert.match(errorText(e, "App"), pattern);
    } finally {
      await fb.close();
    }
  });
}

test("not running gives the clear message", async () => {
  const e = await bridgeError(listApps(opts(tempEndpoint())));
  assert.equal(e.code, "not_running");
  assert.equal(errorText(e), NOT_RUNNING_TEXT);
  assert.equal(NOT_RUNNING_TEXT, "Yerminal is not running. Open Yerminal and try again.");
  const none = await bridgeError(listApps(opts(null)));
  assert.equal(errorText(none), NOT_RUNNING_TEXT);
});

test("method not listed in hello is not called", async () => {
  const fb = await fakeBridge(() => ({ result: {} }), { methods: ["list_apps"] });
  try {
    const e = await bridgeError(addApp({ kind: "web", name: "A", target: "https://a.example" }, opts(fb.endpoint)));
    assert.equal(e.code, "method_unavailable");
    assert.equal(fb.requests.length, 1);
    assert.match(errorText(e), /Update Yerminal/);
  } finally {
    await fb.close();
  }
});

test("framing: reply split over chunks, with CRLF and a multibyte character", async () => {
  const fb = await fakeBridge((req, conn) => {
    const line = JSON.stringify({ id: req.id, result: { apps: [{ id: "c", name: "Çay ☕", kind: "web" }] } }) + "\r\n";
    const bytes = Buffer.from(line, "utf8");
    // split inside the multibyte character and in the middle of the JSON
    const cut = bytes.indexOf(Buffer.from("☕", "utf8")) + 1;
    conn.sock.write(bytes.subarray(0, 5));
    setTimeout(() => conn.sock.write(bytes.subarray(5, cut)), 10);
    setTimeout(() => conn.sock.write(bytes.subarray(cut)), 20);
    return null;
  });
  try {
    const apps = await listApps(opts(fb.endpoint));
    assert.equal(apps[0].name, "Çay ☕");
  } finally {
    await fb.close();
  }
});

test("framing: several lines in one chunk, blank lines skipped", async () => {
  const endpoint = tempEndpoint();
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    sock.once("data", () => {
      // hello reply and list reply arrive together (ids 1 and 2), with blank lines around
      sock.write(
        "\n" +
          JSON.stringify({ id: 1, result: { protocol: 1, methods: ["list_apps"] } }) +
          "\n\r\n" +
          JSON.stringify({ id: 2, result: { apps: APPS } }) +
          "\n",
      );
    });
  });
  await new Promise((res) => server.listen(endpoint, res));
  try {
    const apps = await listApps(opts(endpoint));
    assert.deepEqual(apps, APPS);
  } finally {
    server.close();
  }
});

test("times out when Yerminal does not answer", async () => {
  const fb = await fakeBridge(() => null);
  try {
    const e = await bridgeError(callBridge("list_apps", {}, opts(fb.endpoint, { timeoutMs: 200 })));
    assert.equal(e.code, "timeout");
  } finally {
    await fb.close();
  }
});

test("connection closed before the reply", async () => {
  const fb = await fakeBridge((req, conn) => {
    conn.sock.end();
    return null;
  });
  try {
    const e = await bridgeError(listApps(opts(fb.endpoint)));
    assert.equal(e.code, "connection_closed");
  } finally {
    await fb.close();
  }
});

test("connection-level error with id null fails the call", async () => {
  const fb = await fakeBridge((req, conn) => {
    conn.sock.end(JSON.stringify({ id: null, error: { code: "line_too_long", message: "too long" } }) + "\n");
    return null;
  });
  try {
    const e = await bridgeError(listApps(opts(fb.endpoint)));
    assert.equal(e.code, "line_too_long");
  } finally {
    await fb.close();
  }
});

if (process.platform !== "win32") {
  test("cleanup temp sockets", () => {
    for (const f of fs.readdirSync(os.tmpdir())) if (f.startsWith("yam-")) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  });
}
