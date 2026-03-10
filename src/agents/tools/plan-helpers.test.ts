import { describe, expect, it } from "vitest";
import { decisionToStatus, toPlanEntries } from "./plan-helpers.js";

describe("toPlanEntries", () => {
  it("parses valid exec entries", () => {
    const result = toPlanEntries({
      plans: [
        { tool: "exec", command: "npm run build", matchMode: "strict" },
        { tool: "exec", command: "npm test" },
      ],
    });
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      tool: "exec",
      command: "npm run build",
      matchMode: "strict",
      intent: undefined,
    });
    expect(result[1]?.matchMode).toBe("prefix");
  });

  it("trims command whitespace", () => {
    const result = toPlanEntries({
      plans: [{ tool: "exec", command: "  npm install  " }],
    });
    expect(result[0]?.command).toBe("npm install");
  });

  it("includes intent when provided", () => {
    const result = toPlanEntries({
      plans: [{ tool: "exec", command: "npm build", intent: "Build project" }],
    });
    expect(result[0]?.intent).toBe("Build project");
  });

  it("throws on null/undefined input", () => {
    expect(() => toPlanEntries(null)).toThrow(/plans required/i);
    expect(() => toPlanEntries(undefined)).toThrow(/plans required/i);
  });

  it("throws on empty plans array", () => {
    expect(() => toPlanEntries({ plans: [] })).toThrow(/plans required/i);
  });

  it("throws on missing plans field", () => {
    expect(() => toPlanEntries({ other: 1 })).toThrow(/plans required/i);
  });

  it("throws on non-exec tool", () => {
    expect(() => toPlanEntries({ plans: [{ tool: "file", command: "write" }] })).toThrow(
      /Phase 1/i,
    );
  });

  it("throws on empty command", () => {
    expect(() => toPlanEntries({ plans: [{ tool: "exec", command: "" }] })).toThrow(
      /command is required/i,
    );
  });

  it("throws on invalid entry object", () => {
    expect(() => toPlanEntries({ plans: [42] })).toThrow(/invalid plan entry/i);
  });

  it("rejects && chained commands", () => {
    expect(() =>
      toPlanEntries({ plans: [{ tool: "exec", command: "mkdir foo && cd foo" }] }),
    ).toThrow(/single command.*Split/i);
  });

  it("rejects || chained commands", () => {
    expect(() =>
      toPlanEntries({ plans: [{ tool: "exec", command: "test -d foo || mkdir foo" }] }),
    ).toThrow(/single command.*Split/i);
  });

  it("rejects ; chained commands", () => {
    expect(() => toPlanEntries({ plans: [{ tool: "exec", command: "echo a; echo b" }] })).toThrow(
      /single command.*Split/i,
    );
  });
});

describe("decisionToStatus", () => {
  it("maps allow-once to approved", () => {
    expect(decisionToStatus("allow-once")).toBe("approved");
  });

  it("maps allow-always to approved", () => {
    expect(decisionToStatus("allow-always")).toBe("approved");
  });

  it("maps deny to denied", () => {
    expect(decisionToStatus("deny")).toBe("denied");
  });

  it("maps null to expired", () => {
    expect(decisionToStatus(null)).toBe("expired");
  });

  it("maps unknown string to expired", () => {
    expect(decisionToStatus("something-else")).toBe("expired");
  });
});
