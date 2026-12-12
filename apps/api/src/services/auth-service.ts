import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import { and, eq, gt } from "drizzle-orm";
import type { AppDatabase } from "../db/client";
import { sessions, users } from "../db/schema";
import { isUniqueViolation } from "../db/pg-error";
import { HttpError } from "../http-error";

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
let dummyHash: Promise<string> | undefined;

function dummyPasswordHash(): Promise<string> {
  dummyHash ??= bcrypt.hash("dummy-password-not-a-user", 12);
  return dummyHash;
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function sha256(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function issueRecoveryCode() {
  const recoveryCode = randomBytes(16).toString("base64url");
  return { recoveryCode, recoveryCodeHash: sha256(recoveryCode) };
}

function invalidRecovery(): HttpError {
  return new HttpError(401, { error: "invalid_recovery" });
}

function sessionQuery(db: Pick<AppDatabase, "select">, token: string) {
  return db.select({ id: sessions.id, userId: sessions.userId })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
}

export class AuthService {
  constructor(private readonly db: AppDatabase) {}

  async register(username: string, password: string) {
    const passwordHash = await bcrypt.hash(password, 12);
    const { recoveryCode, recoveryCodeHash } = issueRecoveryCode();
    try {
      return await this.db.transaction(async (tx) => {
        const [user] = await tx.insert(users)
          .values({ username: username.toLowerCase(), passwordHash, recoveryCodeHash })
          .returning({ id: users.id, username: users.username });
        if (!user) throw new Error("user insert returned no row");
        const token = await this.createSession(tx, user.id);
        return { user, token, recoveryCode };
      });
    } catch (error) {
      if (isUniqueViolation(error, "users_username_unique")) {
        throw new HttpError(409, { error: "username_taken" });
      }
      throw error;
    }
  }

  async login(username: string, password: string) {
    const found = await this.db
      .select({ id: users.id, username: users.username, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.username, username.toLowerCase()))
      .limit(1);
    const user = found[0] ?? null;
    const hash = user?.passwordHash ?? (await dummyPasswordHash());
    const matches = await bcrypt.compare(password, hash);
    if (!user || !matches) throw new HttpError(401, { error: "invalid_credentials" });
    const token = await this.db.transaction(async (tx) => {
      // Serialize session creation with a password reset for this user.
      const [current] = await tx.select({ id: users.id }).from(users)
        .where(and(eq(users.id, user.id), eq(users.passwordHash, hash)))
        .for("update");
      if (!current) throw new HttpError(401, { error: "invalid_credentials" });
      return this.createSession(tx, current.id);
    });
    return { user: { id: user.id, username: user.username }, token };
  }

  async recover(username: string, code: string, password: string) {
    const matchingCode = and(eq(users.username, username.toLowerCase()), eq(users.recoveryCodeHash, sha256(code)));
    const [match] = await this.db.select({ id: users.id }).from(users).where(matchingCode);
    if (!match) throw invalidRecovery();

    const passwordHash = await bcrypt.hash(password, 12);
    const { recoveryCode, recoveryCodeHash } = issueRecoveryCode();
    return this.db.transaction(async (tx) => {
      const [updated] = await tx.update(users).set({ passwordHash, recoveryCodeHash })
        .where(matchingCode).returning({ id: users.id });
      if (!updated) throw invalidRecovery();
      const revoked = await tx.delete(sessions).where(eq(sessions.userId, updated.id))
        .returning({ id: sessions.id });
      return { userId: updated.id, revokedSessionIds: new Set(revoked.map(({ id }) => id)), recoveryCode };
    });
  }

  async rotateRecoveryCode(token: string, password: string) {
    const session = await this.readSession(token);
    if (!session) throw new HttpError(401, { error: "unauthorized" });
    const [user] = await this.db.select({ passwordHash: users.passwordHash })
      .from(users).where(eq(users.id, session.userId));
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new HttpError(401, { error: "invalid_credentials" });
    }

    const { recoveryCode, recoveryCodeHash } = issueRecoveryCode();
    await this.db.transaction(async (tx) => {
      const [current] = await tx.select({ id: users.id }).from(users)
        .where(and(eq(users.id, session.userId), eq(users.passwordHash, user.passwordHash)))
        .for("update");
      const [active] = await sessionQuery(tx, token).for("share");
      if (!current || !active) throw new HttpError(401, { error: "unauthorized" });
      await tx.update(users).set({ recoveryCodeHash }).where(eq(users.id, current.id));
    });
    return recoveryCode;
  }

  async logout(token: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
  }

  async readSession(token: string) {
    const [session] = await sessionQuery(this.db, token);
    return session ?? null;
  }

  async acceptSocketSession(token: string, accept: (session: { id: string; userId: string } | null) => void) {
    await this.db.transaction(async (tx) => {
      // A reset either deletes this row first or can revoke the socket after it is attached.
      const [session] = await sessionQuery(tx, token).for("share");
      accept(session ?? null);
    });
  }

  async me(token: string): Promise<{ id: string; username: string } | null> {
    const session = await this.readSession(token);
    if (!session) return null;
    const rows = await this.db
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(eq(users.id, session.userId))
      .limit(1);
    return rows[0] ?? null;
  }

  private async createSession(db: Pick<AppDatabase, "insert">, userId: string): Promise<string> {
    const token = newToken();
    await db.insert(sessions).values({
      userId,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + SESSION_MS),
    });
    return token;
  }
}
