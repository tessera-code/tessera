import { describe, expect, it } from "vitest";
import { verifyLicence } from "@tessera/licensing";
import { earnsLicence, licenceFor } from "./issue.js";
import { order, PRODUCT, signingKey } from "./test-helpers.js";

describe("earnsLicence", () => {
  it("is true for a paid order of the licence product", () => {
    expect(earnsLicence(order(), PRODUCT)).toBe(true);
    expect(earnsLicence(order({ status: "partially_refunded" }), PRODUCT)).toBe(true);
  });

  it("is false for refunds, unpaid orders, other products and orders without an email", () => {
    expect(earnsLicence(order({ status: "refunded" }), PRODUCT)).toBe(false);
    expect(earnsLicence(order({ status: "pending", paid: false }), PRODUCT)).toBe(false);
    expect(earnsLicence(order({ product_id: "something-else" }), PRODUCT)).toBe(false);
    expect(earnsLicence(order({ customer: { email: null, name: null } }), PRODUCT)).toBe(false);
  });
});

describe("licenceFor", () => {
  it("makes a key the app accepts, naming the buyer", () => {
    const { signing, trusted } = signingKey();
    const { key, email, orderId } = licenceFor(order(), signing);
    expect({ email, orderId }).toEqual({ email: "ada@example.com", orderId: "ord-1" });
    expect(verifyLicence(key, [trusted])).toEqual({ id: "ord-1", keyId: "k-test", email: "ada@example.com", name: "Ada Lovelace", issuedAt: "2026-12-15T10:00:00.000Z" });
  });

  it("gives the same key every time for the same order, so lost keys can be sent again", () => {
    const { signing } = signingKey();
    expect(licenceFor(order(), signing).key).toBe(licenceFor(order(), signing).key);
    expect(licenceFor(order({ id: "ord-2" }), signing).key).not.toBe(licenceFor(order(), signing).key);
  });

  it("falls back to the customer's name, and leaves it out when there is none", () => {
    const { signing, trusted } = signingKey();
    expect(verifyLicence(licenceFor(order({ billing_name: null }), signing).key, [trusted]).name).toBe("Ada");
    expect(verifyLicence(licenceFor(order({ billing_name: null, customer: { email: "a@b.co", name: null } }), signing).key, [trusted])).not.toHaveProperty("name");
  });
});
