import { describe, expect, it } from "vitest";
import { signValue, verifyValue } from "../src";
import { pkceChallenge } from "../src/auth/tokens";

const secret = "a-test-secret-of-32-characters-or-more";

describe("signValue", () => {
  it("gives a signature that verifyValue accepts for the same value", async () => {
    const signature = await signValue(secret, "confirm:asha@example.com");

    expect(signature).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await verifyValue(secret, "confirm:asha@example.com", signature)).toBe(true);
  });

  it("refuses another value, another secret, and a bad signature", async () => {
    const signature = await signValue(secret, "confirm:asha@example.com");

    expect(await verifyValue(secret, "leave:asha@example.com", signature)).toBe(false);
    expect(await verifyValue(`${secret}x`, "confirm:asha@example.com", signature)).toBe(false);
    expect(await verifyValue(secret, "confirm:asha@example.com", "not base64!")).toBe(false);
  });

  it("needs a secret of 32 characters or more", async () => {
    const short = "x".repeat(31);
    await expect(signValue(short, "confirm:asha@example.com")).rejects.toThrow("the secret must have 32 characters or more");
    await expect(verifyValue(short, "confirm:asha@example.com", "AAAA")).rejects.toThrow("the secret must have 32 characters or more");
  });
});

describe("pkceChallenge", () => {
  it("gives the S256 challenge of the example of RFC 7636, appendix B", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await pkceChallenge(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});
