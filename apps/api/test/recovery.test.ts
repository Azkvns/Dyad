import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { sessions, users } from "../src/db/schema";
import { hub } from "../src/services/hub";
import { resetDatabase, sessionCookie, testDatabaseUrl } from "./helpers";
import { closeQuiet, connect, listenEphemeral, openClient, waitClose, waitFor } from "./ws";

const originalPassword = "password1";
const newPassword = "new-password2";
const wrongCode = "Z".repeat(22);

describe("recovery code", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({ databaseUrl: testDatabaseUrl(), logger: false });
    await resetDatabase(app.db);
  });

  afterEach(async () => {
    await app.close();
  });

  function authPost(route: string, payload: object, cookie?: string) {
    return app.inject({
      method: "POST",
      url: `/api/auth/${route}`,
      headers: cookie ? { cookie } : {},
      payload,
    });
  }

  async function register(username = "alice") {
    const response = await authPost("register", { username, password: originalPassword });
    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { recoveryCode } = response.json<{ recoveryCode: string }>();
    expect(Buffer.from(recoveryCode, "base64url")).toHaveLength(16);
    return { recoveryCode, cookie: `dyad_session=${sessionCookie(response).token}` };
  }

  function recover(recoveryCode: string, username = "ALICE", password = newPassword, confirmation = password) {
    return authPost("recover", { username, recoveryCode, password, passwordConfirmation: confirmation });
  }

  it("issues the code once and stores its hash", async () => {
    const { recoveryCode, cookie } = await register();
    const [user] = await app.db.select().from(users);
    expect(user?.recoveryCodeHash).toBe(createHash("sha256").update(recoveryCode).digest("hex"));
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie } })).json()).not.toHaveProperty("recoveryCode");
  });

  it("rotates the code for a legacy account only with its current password", async () => {
    await app.db.insert(users).values({ username: "alice", passwordHash: await bcrypt.hash(originalPassword, 12) });
    const login = await authPost("login", { username: "alice", password: originalPassword });
    const cookie = `dyad_session=${sessionCookie(login).token}`;
    expect((await authPost("recovery-code", { password: originalPassword })).statusCode).toBe(401);
    expect((await authPost("recovery-code", { password: newPassword }, cookie)).json()).toEqual({ error: "invalid_credentials" });
    const first = await authPost("recovery-code", { password: originalPassword }, cookie);
    const second = await authPost("recovery-code", { password: originalPassword }, cookie);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const code = second.json().recoveryCode;
    expect(code).not.toBe(first.json().recoveryCode);
    expect((await recover(first.json().recoveryCode)).statusCode).toBe(401);
    expect((await recover(code)).statusCode).toBe(200);
  });

  it("rejects invalid passwords and mismatched confirmation without consuming the code", async () => {
    const { recoveryCode } = await register();
    expect((await recover(recoveryCode, "alice", "short")).json()).toEqual({
      error: "validation_error", fields: { password: "too_short" },
    });
    expect((await recover(recoveryCode, "alice", "я".repeat(37))).json()).toEqual({
      error: "validation_error", fields: { password: "too_long" },
    });
    expect((await recover(recoveryCode, "alice", newPassword, originalPassword)).json()).toEqual({
      error: "validation_error", fields: { passwordConfirmation: "invalid" },
    });
    expect((await recover(recoveryCode)).statusCode).toBe(200);
  });

  it("rejects a wrong code and an unknown username with the same response, then limits attempts", async () => {
    await register();
    const wrong = await recover(wrongCode);
    const unknown = await recover(wrongCode, "unknown");
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: "invalid_recovery" });
    expect(unknown.json()).toEqual(wrong.json());
    for (let attempt = 2; attempt < 10; attempt++) {
      expect((await recover(wrongCode)).statusCode).toBe(401);
    }
    const limited = await recover(wrongCode, "unknown");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toMatch(/^\d+$/);
  });

  it("revokes all old sessions and sockets, consumes the code and replaces the password", async () => {
    const { recoveryCode, cookie } = await register();
    const secondLogin = await authPost("login", { username: "alice", password: originalPassword });
    const otherCookie = `dyad_session=${sessionCookie(secondLogin).token}`;
    const bob = await register("bob");
    const dialog = await app.inject({
      method: "POST", url: "/api/dialogs", headers: { cookie }, payload: { username: "bob" },
    });
    expect(dialog.statusCode).toBe(201);
    const dialogId = dialog.json().id;
    const port = await listenEphemeral(app);
    const old = await openClient(port, cookie);
    const second = await openClient(port, otherCookie);
    const peer = await openClient(port, bob.cookie);
    try {
      await Promise.all([old, second, peer].map(({ frames }) => waitFor(frames, (frame) => frame.type === "ready")));
      expect(hub.socketCount((await app.inject({ url: "/api/auth/me", headers: { cookie } })).json().id)).toBe(2);
      const closes = Promise.all([waitClose(old.ws, 5000), waitClose(second.ws, 5000)]);
      const reset = await recover(recoveryCode);
      expect(reset.statusCode).toBe(200);
      expect(reset.headers["set-cookie"]).toBeUndefined();
      expect(reset.headers["cache-control"]).toBe("no-store");
      expect(reset.json().recoveryCode).not.toBe(recoveryCode);
      expect(await closes).toEqual([4401, 4401]);
      expect(await waitClose(connect(port, cookie))).toBe(4401);
      for (const revoked of [cookie, otherCookie]) {
        expect((await app.inject({ url: `/api/dialogs/${dialogId}/messages`, headers: { cookie: revoked } })).statusCode).toBe(401);
      }
      const message = await app.inject({
        method: "POST", url: `/api/dialogs/${dialogId}/messages`, headers: { cookie: bob.cookie },
        payload: { body: "test after reset", clientMsgId: randomUUID() },
      });
      expect(message.statusCode).toBe(201);
      expect(old.frames).not.toContainEqual(expect.objectContaining({ type: "message.new" }));
      expect(second.frames).not.toContainEqual(expect.objectContaining({ type: "message.new" }));
      expect((await app.db.select().from(sessions))).toHaveLength(1);
      expect((await recover(recoveryCode)).statusCode).toBe(401);
      expect((await authPost("login", { username: "alice", password: originalPassword })).statusCode).toBe(401);
      expect((await authPost("login", { username: "alice", password: newPassword })).statusCode).toBe(200);
      expect((await recover(reset.json().recoveryCode)).statusCode).toBe(200);
    } finally {
      await Promise.all([old, second, peer].map(({ ws }) => closeQuiet(ws)));
    }
  });

  it("allows only one parallel reset using a code", async () => {
    const { recoveryCode } = await register();
    const passwords = [newPassword, "another-password3"];
    const responses = await Promise.all(passwords.map((password) => recover(recoveryCode, "alice", password)));
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 401]);
    for (const [index, password] of passwords.entries()) {
      const login = await authPost("login", { username: "alice", password });
      expect(login.statusCode).toBe(responses[index]?.statusCode);
    }
  });
});
