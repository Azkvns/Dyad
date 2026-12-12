import {
  loginBodySchema, recoveryBodySchema, registerBodySchema, rotateRecoveryBodySchema, zodIssuesToFields,
} from "contracts";
import type { FastifyInstance } from "fastify";
import { cookieToken } from "../current-user";
import { HttpError } from "../http-error";
import { AuthService } from "../services/auth-service";
import { hub } from "../services/hub";
import { sessionCookieOptions } from "../session-cookie";

const RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const RECOVERY_ATTEMPTS = 10;

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const auth = new AuthService(app.db);
  const attempts = new Map<string, number>();
  let resetAt = Date.now() + RECOVERY_WINDOW_MS;

  app.post("/register", async (request, reply) => {
    const parsed = registerBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, {
        error: "validation_error",
        fields: zodIssuesToFields(parsed.error.issues),
      });
    }
    const { user, token, recoveryCode } = await auth.register(parsed.data.username, parsed.data.password);
    reply.setCookie("dyad_session", token, sessionCookieOptions(process.env.NODE_ENV));
    return reply.header("Cache-Control", "no-store").status(201).send({ ...user, recoveryCode });
  });

  app.post("/login", async (request, reply) => {
    const parsed = loginBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, {
        error: "validation_error",
        fields: zodIssuesToFields(parsed.error.issues),
      });
    }
    const { user, token } = await auth.login(parsed.data.username, parsed.data.password);
    reply.setCookie("dyad_session", token, sessionCookieOptions(process.env.NODE_ENV));
    return reply.status(200).send({ id: user.id, username: user.username });
  });

  app.post("/logout", async (request, reply) => {
    const token = cookieToken(request.headers.cookie);
    if (!token) throw new HttpError(401, { error: "unauthorized" });
    const session = await auth.readSession(token);
    if (!session) throw new HttpError(401, { error: "unauthorized" });
    await auth.logout(token);
    hub.revokeSessions(session.userId, new Set([session.id]));
    reply.clearCookie("dyad_session", { path: "/" });
    return reply.status(204).send();
  });

  app.post("/recover", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const now = Date.now();
    if (now >= resetAt) {
      attempts.clear();
      resetAt = now + RECOVERY_WINDOW_MS;
    }
    const count = attempts.get(request.ip);
    if ((count ?? 0) >= RECOVERY_ATTEMPTS || (count === undefined && attempts.size >= 10_000)) {
      reply.header("Retry-After", String(Math.ceil((resetAt - now) / 1000)));
      throw new HttpError(429, { error: "recovery_rate_limited" });
    }
    attempts.set(request.ip, (count ?? 0) + 1);

    const parsed = recoveryBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, {
        error: "validation_error",
        fields: zodIssuesToFields(parsed.error.issues),
      });
    }
    const { username, recoveryCode, password } = parsed.data;
    const result = await auth.recover(username, recoveryCode, password);
    hub.revokeSessions(result.userId, result.revokedSessionIds);
    return reply.send({ recoveryCode: result.recoveryCode });
  });

  app.post("/recovery-code", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const token = cookieToken(request.headers.cookie);
    if (!token) throw new HttpError(401, { error: "unauthorized" });
    const parsed = rotateRecoveryBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HttpError(400, {
        error: "validation_error",
        fields: zodIssuesToFields(parsed.error.issues),
      });
    }
    return reply.send({ recoveryCode: await auth.rotateRecoveryCode(token, parsed.data.password) });
  });

  app.get("/me", async (request, reply) => {
    const token = cookieToken(request.headers.cookie);
    const user = token ? await auth.me(token) : null;
    if (!user) throw new HttpError(401, { error: "unauthorized" });
    return reply.status(200).send(user);
  });
}
