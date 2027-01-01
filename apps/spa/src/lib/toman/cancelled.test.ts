import { describe, expect, it } from "vitest";
import { isCancelled } from "./cancelled";

describe("isCancelled", () => {
  it("is true when the person closed the prompt, however deep the wallet wrapped it", () => {
    expect(isCancelled(Object.assign(new Error("x"), { name: "NotAllowedError" }))).toBe(true);
    expect(isCancelled(new Error("outer", { cause: new Error("An unknown RPC error", { cause: { name: "UserRejectedRequestError" } }) }))).toBe(true);
    expect(isCancelled(Object.assign(new Error("An unknown RPC error occurred."), { details: "The operation either timed out or was not allowed." }))).toBe(true);
    expect(isCancelled({ code: 4001 })).toBe(true);
  });
  it("is false when nobody paid for the step: then the signed answer goes out instead", () => {
    for (const m of ["UserOperation rejected because paymaster validation failed", "tank empty", "account not allowed", "request denied by sponsor", "reverted"]) expect(isCancelled(new Error(m))).toBe(false);
    expect(isCancelled(undefined)).toBe(false);
  });
});
