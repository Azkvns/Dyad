import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { createDatabase, type AppDatabase } from "./db/client";
import { attachGateway } from "./gateway";
import { HttpError } from "./http-error";
import { authRoutes } from "./routes/auth";
import { bindHub } from "./services/hub";
import { blockRoutes } from "./routes/blocks";
import { dialogRoutes } from "./routes/dialogs";
import { reportRoutes } from "./routes/reports";
import { userRoutes } from "./routes/users";
import { registerWeb } from "./web-dist";

declare module "fastify" {
  interface FastifyInstance {
    db: AppDatabase;
  }
}

export async function buildApp(options: {
  databaseUrl: string;
  logger: boolean;
  idleMs?: number;
  webDist?: string;
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.logger });
  const database = createDatabase(options.databaseUrl);
  app.decorate("db", database.db);
  bindHub(database.db, app.log);
  app.addHook("onClose", async () => {
    await database.close();
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send(error.body);
    }
    request.log.error({ errorType: error instanceof Error ? error.name : "unknown" }, "unhandled error");
    return reply.status(500).send({ error: "internal" });
  });
  await app.register(cookie);
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(userRoutes, { prefix: "/api/users" });
  await app.register(dialogRoutes, { prefix: "/api/dialogs" });
  await app.register(blockRoutes, { prefix: "/api/blocks" });
  await app.register(reportRoutes, { prefix: "/api/reports" });
  attachGateway(app, options.idleMs);
  await registerWeb(app, options.webDist);
  if (process.env.NODE_ENV === "test") {
    app.get("/__test/boom", async () => {
      throw new Error("relation users does not exist");
    });
  }
  return app;
}
