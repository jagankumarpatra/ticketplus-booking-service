import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock("google-auth-library", () => ({ OAuth2Client: class { verifyIdToken = verifyIdToken; } }));
import { app } from "../src/app.js";
import { User } from "../src/models.js";

describe("Google sign-in", () => {
  let replica: MongoMemoryReplSet;
  beforeAll(async () => {
    process.env.JWT_SECRET = "test-jwt-secret-at-least-32-characters";
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] });
    await mongoose.connect(replica.getUri()); await User.init();
  }, 120_000);
  afterAll(async () => { delete process.env.GOOGLE_CLIENT_ID; await mongoose.disconnect(); await replica?.stop(); }, 30_000);
  it("verifies the audience, creates one user, and refuses implicit password-account linking", async () => {
    const server = app.listen(0); const address = server.address(); if (!address || typeof address === "string") throw new Error("No test server");
    const post = () => fetch(`http://127.0.0.1:${address.port}/api/auth/google`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: "signed-token" }) });
    try {
      verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: "google-subject", email: "google@example.test", email_verified: true, name: "Google user" }) });
      expect((await post()).status).toBe(200);
      expect(verifyIdToken).toHaveBeenCalledWith({ idToken: "signed-token", audience: "test-client-id" });
      expect((await post()).status).toBe(200);
      expect(await User.countDocuments({ googleId: "google-subject" })).toBe(1);
      await User.create({ name: "Existing", email: "existing@example.test", passwordHash: "existing-hash", role: "USER" });
      verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: "other-subject", email: "existing@example.test", email_verified: true }) });
      expect((await post()).status).toBe(409);
      verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: "unverified", email: "unverified@example.test", email_verified: false }) });
      expect((await post()).status).toBe(401);
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  }, 30_000);
});
