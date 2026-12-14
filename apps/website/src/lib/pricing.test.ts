import { describe, expect, it } from "vitest";
import config from "../config/pricing.json";
import { formatPrice, readPricing } from "./pricing";

describe("readPricing", () => {
  it("accepts the checked-in settings", () => {
    expect(() => readPricing(config)).not.toThrow();
  });

  it("accepts a price and a checkout link", () => {
    expect(readPricing({ price: 49, currency: "EUR", checkoutUrl: "https://shop.example.test/buy" })).toEqual({
      price: 49,
      currency: "EUR",
      checkoutUrl: "https://shop.example.test/buy",
    });
  });

  it("rejects mistakes", () => {
    expect(() => readPricing({ price: "49", currency: "USD", checkoutUrl: null })).toThrow(/price/);
    expect(() => readPricing({ price: 0, currency: "USD", checkoutUrl: null })).toThrow(/price/);
    expect(() => readPricing({ price: 49, currency: "dollars", checkoutUrl: null })).toThrow(/currency/);
    expect(() => readPricing({ price: 49, currency: "USD", checkoutUrl: "http://shop.example.test" })).toThrow(/checkoutUrl/);
    expect(() => readPricing(null)).toThrow();
  });
});

describe("formatPrice", () => {
  it("formats whole and fractional amounts", () => {
    expect(formatPrice(49, "USD")).toBe("$49");
    expect(formatPrice(49.5, "USD")).toBe("$49.50");
    expect(formatPrice(49, "EUR")).toBe("€49");
  });
});
