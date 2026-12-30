import type { DecodedIdToken } from "firebase-admin/auth";
import { describe, expect, it } from "vitest";
import { hasUnverifiedEmail } from "../emailVerification";

const user = (provider: string, verified?: boolean) =>
  ({
    firebase: { sign_in_provider: provider },
    email_verified: verified,
  }) as unknown as DecodedIdToken;

describe("hasUnverifiedEmail", () => {
  it.each([
    ["password", false, true],
    ["password", undefined, true],
    ["password", true, false],
    ["google.com", false, false],
  ])("%s with email_verified=%s is %s", (provider, verified, expected) => {
    expect(hasUnverifiedEmail(user(provider, verified))).toBe(expected);
  });
});
