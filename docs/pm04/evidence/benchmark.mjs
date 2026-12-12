import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";

const requireApi = createRequire(new URL("../../../apps/api/package.json", import.meta.url));
const WebSocket = requireApi("ws");
const docker = promisify(execFile);
const [target, dyadName, postgresName, output] = process.argv.slice(2);
if (!target || !dyadName || !postgresName || !output || new URL(target).hostname !== "127.0.0.1") {
  throw new Error("Usage: node benchmark.mjs http://127.0.0.1:PORT DYAD_CONTAINER PG_CONTAINER OUTPUT_DIR");
}

const startedAt = new Date().toISOString();
const requests = 75;
const warmup = 10;
const seedMessages = 110;
const resourceSamples = 5;
const stats = [];
const resourcePhases = [];

async function request(path, { cookie, body, expected = 200 } = {}) {
  const response = await fetch(new URL(path, target), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(cookie && { cookie }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (response.status !== expected) throw new Error(`${path}: HTTP ${response.status}, expected ${expected}`);
  return { result, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function register(prefix) {
  const username = `${prefix}_${randomBytes(6).toString("hex")}`;
  const { cookie } = await request("/api/auth/register", {
    body: { username, password: randomBytes(18).toString("base64url") }, expected: 201,
  });
  if (!cookie) throw new Error("Registration did not issue a session cookie");
  return { username, cookie };
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const round = (value) => Number(value.toFixed(3));
  return {
    mean: round(values.reduce((sum, value) => sum + value, 0) / sorted.length),
    median: round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2),
    p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]),
    min: round(sorted[0]),
    max: round(sorted.at(-1)),
  };
}

async function timings(label, operation) {
  for (let i = 0; i < warmup; i++) await operation();
  const values = [];
  const failures = {};
  for (let i = 0; i < requests; i++) {
    const start = performance.now();
    try {
      await operation();
      values.push(performance.now() - start);
    } catch (error) {
      failures[error.message] = (failures[error.message] ?? 0) + 1;
    }
  }
  return { label, requests, errors: requests - values.length, failures, milliseconds: summarize(values) };
}

async function sample(phase, workload) {
  const controller = new AbortController();
  const activity = workload?.(controller.signal);
  // Keep failed workloads observable without leaving an unhandled promise while stats is running.
  const result = activity?.then(
    (count) => ({ count }),
    (error) => ({ error }),
  );
  const start = performance.now();
  try {
    for (let index = 1; index <= resourceSamples; index++) {
      const { stdout } = await docker("docker", [
        "stats", "--no-stream", "--format", "{{json .}}", dyadName, postgresName,
      ], { timeout: 15_000 });
      const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
      if (lines.length !== 2) throw new Error("Expected two containers in docker stats");
      const timestamp = new Date().toISOString();
      for (const { Name, CPUPerc, MemUsage, MemPerc } of lines) {
        stats.push([timestamp, phase, index, Name, CPUPerc, MemUsage, MemPerc].join("\t"));
      }
      if (index < resourceSamples) await pause(500);
    }
  } finally {
    controller.abort();
    const outcome = await result;
    if (outcome?.error) throw outcome.error;
    resourcePhases.push({ phase, samplesPerContainer: resourceSamples, operations: outcome?.count ?? 0,
      seconds: Number(((performance.now() - start) / 1000).toFixed(2)) });
  }
}

function awaitFrame(socket, predicate) {
  return new Promise((resolveFrame, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", receive);
      reject(new Error("Timed out waiting for WebSocket frame"));
    }, 5000);
    function receive(raw) {
      if (!predicate(JSON.parse(String(raw)))) return;
      clearTimeout(timer);
      socket.off("message", receive);
      resolveFrame();
    }
    socket.on("message", receive);
  });
}

function connect(cookie) {
  const url = new URL("/ws", target);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers: { cookie }, handshakeTimeout: 5000 });
  socket.on("error", () => {});
  return socket;
}

const [alice, bob] = await Promise.all([register("bench_a"), register("bench_b")]);
const { result: dialog } = await request("/api/dialogs", {
  cookie: alice.cookie, body: { username: bob.username }, expected: 201,
});
const messagePath = `/api/dialogs/${dialog.id}/messages`;
const read = (path) => request(path, { cookie: alice.cookie });
const send = () => request(messagePath, {
  cookie: alice.cookie, body: { body: "Синтетическое сообщение для замеров", clientMsgId: randomUUID() },
  expected: 201,
});
for (let i = 0; i < seedMessages; i++) await send();
const api = [];
for (const [label, operation] of [
  ["GET /api/auth/me", () => read("/api/auth/me")],
  ["GET /api/dialogs", () => read("/api/dialogs")],
  ["GET /api/dialogs/:id/messages?limit=50", () => read(`${messagePath}?limit=50`)],
  ["POST /api/dialogs/:id/messages", send],
]) {
  api.push(await timings(label, operation));
}
await pause(1500);
await sample("idle");
await sample("http_reads", async (signal) => {
  const counts = await Promise.all(Array.from({ length: 4 }, async () => {
    let count = 0;
    while (!signal.aborted) {
      await read(`${messagePath}?limit=50`);
      count++;
      await pause(60);
    }
    return count;
  }));
  return counts.reduce((sum, count) => sum + count, 0);
});

const sockets = [connect(alice.cookie), connect(bob.cookie)];
try {
  await Promise.all(sockets.map((socket) => awaitFrame(socket, (frame) => frame.type === "ready")));
  await sample("websocket_exchange", async (signal) => {
    let count = 0;
    while (!signal.aborted) {
      const sender = sockets[count % 2];
      const receiver = sockets[(count + 1) % 2];
      const body = `Синтетический обмен ${count + 1}`;
      const received = awaitFrame(receiver, (frame) => frame.type === "message.new" && frame.message.body === body);
      sender.send(JSON.stringify({ type: "message.send", dialogId: dialog.id, body, clientMsgId: randomUUID() }));
      await received;
      count++;
      await pause(100);
    }
    return count;
  });
} finally {
  for (const socket of sockets) socket.terminate();
}

const outputDirectory = resolve(output);
await mkdir(outputDirectory, { recursive: true });
const report = { startedAt, finishedAt: new Date().toISOString(), node: process.version, target,
  requestsPerScenario: requests, warmupPerScenario: warmup, seedMessages, api, resourcePhases };
await writeFile(join(outputDirectory, "performance.json"), JSON.stringify(report, null, 2) + "\n");
await writeFile(join(outputDirectory, "docker-stats.txt"),
  "timestamp_utc\tphase\tsample\tcontainer\tcpu\tmemory_used / limit\tmemory_percent\n" + stats.join("\n") + "\n");
console.log(JSON.stringify(report, null, 2));
