import type { DecodedIdToken } from "firebase-admin/auth";

/**
 * True when an email/password user has not proven they own their address.
 * OAuth providers verify email themselves.
 */
export function hasUnverifiedEmail(user: DecodedIdToken): boolean {
  return (
    user.firebase?.sign_in_provider === "password" &&
    user.email_verified !== true
  );
}
