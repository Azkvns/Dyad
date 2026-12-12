import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";

const [mode, base, project, override] = process.argv.slice(2);
if (!["restart", "upgrade"].includes(mode) || !base || new URL(base).hostname !== "127.0.0.1" ||
    !project?.startsWith("dyad-pm04") || !override) {
  throw new Error("Usage: node deployment-check.mjs restart|upgrade http://127.0.0.1:PORT dyad-pm04-PROJECT OVERRIDE.yml");
}
const exec = promisify(execFile);
const compose = (...args) => exec("docker", [
  "compose", "-p", project, "-f", "docker-compose.yml", "-f", override, ...args,
], { timeout: 240_000 });

async function request(path, { cookie, body, expected = 200 } = {}) {
  const response = await fetch(new URL(path, base), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(cookie && { cookie }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, expected, path);
  const data = path === "/" ? await response.text() : await response.json();
  return { data, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function register(prefix) {
  const username = `${prefix}_${randomBytes(5).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const { data, cookie } = await request("/api/auth/register", { body: { username, password }, expected: 201 });
  assert.equal(data.username, username);
  assert.ok(cookie);
  assert.equal(typeof data.recoveryCode, mode === "restart" ? "string" : "undefined");
  return { id: data.id, username, password, cookie };
}

async function ready() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await request("/");
      return;
    } catch {
      await pause(500);
    }
  }
  throw new Error("Application did not return HTTP 200 after startup");
}

async function migrations() {
  const { stdout } = await compose("exec", "-T", "postgres", "psql", "-U", "dyad", "-d", "dyad",
    "-Atc", "select count(*) from drizzle.__drizzle_migrations");
  return Number(stdout.trim());
}

await ready();
const migrationCount = await migrations();
assert.equal(migrationCount, mode === "restart" ? 2 : 1);
console.log(`root HTTP 200; initial migrations: ${migrationCount}`);
const alice = await register("smoke_a");
const bob = await register("smoke_b");
console.log("registration: HTTP 201 for both synthetic users");
const { data: dialog } = await request("/api/dialogs", {
  cookie: alice.cookie, body: { username: bob.username }, expected: 201,
});
const path = `/api/dialogs/${dialog.id}/messages`;
const body = "Сообщение для проверки сохранности";
const { data: sent } = await request(path, {
  cookie: alice.cookie, body: { body, clientMsgId: randomUUID() }, expected: 201,
});
async function checkHistory() {
  const { data } = await request(path, { cookie: bob.cookie });
  assert.ok(data.messages.some((message) => message.id === sent.id && message.body === body));
}
await checkHistory();
console.log("message write: HTTP 201; peer history: HTTP 200 with the saved message");

if (mode === "restart") {
  await compose("restart", "postgres");
  await compose("up", "-d", "--wait", "postgres");
  await compose("restart", "dyad");
  console.log("Compose restarted postgres and dyad");
} else {
  await compose("up", "-d", "--no-deps", "--build", "--wait", "dyad");
  console.log("Compose replaced Dyad with a build from the working tree");
}

await ready();
assert.equal(await migrations(), 2);
assert.equal((await request("/api/auth/me", { cookie: alice.cookie })).data.id, alice.id);
await checkHistory();
console.log("after startup: HTTP 200; migrations: 2; session and message retained");
if (mode === "upgrade") {
  const { stdout } = await compose("exec", "-T", "postgres", "psql", "-U", "dyad", "-d", "dyad", "-Atc",
    "select count(*) from users where recovery_code_hash is null");
  assert.ok(Number(stdout.trim()) >= 2);
  const { data } = await request("/api/auth/recovery-code", { cookie: alice.cookie, body: { password: alice.password } });
  assert.ok(/^[A-Za-z0-9_-]{22}$/.test(data.recoveryCode));
  console.log("legacy recovery hash was NULL; authenticated code issuance: HTTP 200");
}
