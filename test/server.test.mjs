import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/** Starts the stdio server, sends JSON-RPC lines, collects replies by id. */
function startServer() {
  const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  let buf = "";
  const waiters = new Map();
  const seen = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line); // stdout must carry only JSON-RPC
      if (msg.id !== undefined) {
        if (waiters.has(msg.id)) waiters.get(msg.id)(msg);
        else seen.set(msg.id, msg);
      }
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const request = (id, method, params) => {
    send({ jsonrpc: "2.0", id, method, params });
    return new Promise((res, rej) => {
      if (seen.has(id)) return res(seen.get(id));
      const t = setTimeout(() => rej(new Error(`no reply for ${method}`)), 10_000);
      waiters.set(id, (m) => {
        clearTimeout(t);
        res(m);
      });
    });
  };
  return { child, send, request };
}

test("stdio server lists both tools", async () => {
  const { child, send, request } = startServer();
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "yerminal-apps");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list = await request(2, "tools/list", {});
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["add_app", "list_apps"]);
    const add = list.result.tools.find((t) => t.name === "add_app");
    assert.match(add.description, /approve/);
    assert.match(add.description, /Nothing is launched/);
    assert.match(add.description, /only allowed way to add an app/);
    assert.deepEqual(add.inputSchema.properties.kind.enum, ["exe", "web"]);
  } finally {
    child.kill();
  }
});

test("stdio server with no reachable bridge returns the not-running text", async () => {
  const env = { ...process.env, USERNAME: `nobody-${process.pid}-${Date.now()}`, XDG_RUNTIME_DIR: "" };
  const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"], env });
  child.stdout.setEncoding("utf8");
  let buf = "";
  const replies = [];
  child.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  const waitFor = async (id) => {
    for (let i = 0; i < 200; i++) {
      const r = replies.find((m) => m.id === id);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(`no reply ${id}`);
  };
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    await waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add_app", arguments: { kind: "web", name: "X", target: "https://x.example" } } });
    const r = await waitFor(2);
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /^Yerminal is not running. Open Yerminal and try again. /);
    assert.match(r.result.content[0].text, /Do not add the app any other way/);
  } finally {
    child.kill();
  }
});
