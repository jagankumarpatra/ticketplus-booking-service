import { describe, expect, it } from "vitest";
import { ConflictError } from "../src/errors.js";

describe("ConflictError", () => {
  it("represents a conflict as HTTP 409", () => {
    expect(new ConflictError().status).toBe(409);
  });
});
