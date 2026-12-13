import { describe, expect, it } from "vitest";
import {
  detectPageState,
  evaluatePaymentGuard,
  extractPrices,
  extractTimes,
  isPaymentOrFinalSubmitAction,
  isSensitivePaymentField,
  type PageDetectionInput,
} from "../src/browser/detector.js";

function page(overrides: Partial<PageDetectionInput> = {}): PageDetectionInput {
  return {
    url: "https://example.com/search",
    title: "Search",
    bodyText: "Ordinary search results.",
    iframeSrcs: [],
    inputMeta: [],
    ...overrides,
  };
}

describe("detectPageState", () => {
  it("detects Cloudflare and HTTP 403 site blocks", () => {
    const result = detectPageState(
      page({
        url: "https://shop.example/cdn-cgi/challenge-platform/h/g/orchestrate",
        title: "Just a moment...",
        bodyText: "Checking your browser before you continue. Access denied.",
        httpStatus: 403,
        iframeSrcs: ["https://shop.example/cdn-cgi/challenge-platform/h/g/orchestrate"],
      }),
    );

    expect(result.blocked).toBe(true);
    expect(result.reason).toBe("site_blocked");
    expect(result.httpStatus).toBe(403);
    expect(result.signals).toEqual(
      expect.arrayContaining([
        "site_blocked:cloudflare-just-a-moment",
        "site_blocked:cloudflare-checking-browser",
        "site_blocked:cloudflare-challenge",
        "site_blocked:access-denied",
        "site_blocked:http-403",
      ]),
    );
    expect(result.summary).toContain("blocked the automated browser");
  });

  it("detects reCAPTCHA, hCaptcha, and Turnstile", () => {
    const vendors: Array<{ src: string; signal: string }> = [
      { src: "https://www.google.com/recaptcha/api2/anchor", signal: "captcha:recaptcha" },
      { src: "https://hcaptcha.com/captcha/v1", signal: "captcha:hcaptcha" },
      { src: "https://challenges.cloudflare.com/turnstile/v0/api.js", signal: "captcha:turnstile" },
    ];

    for (const vendor of vendors) {
      const result = detectPageState(
        page({
          title: "Verify you are human",
          bodyText: "I'm not a robot. Complete the captcha to continue.",
          iframeSrcs: [vendor.src],
          inputMeta: [{ name: "g-recaptcha-response" }],
        }),
      );
      expect(result.blocked).toBe(true);
      expect(result.reason).toBe("captcha");
      expect(result.signals).toContain(vendor.signal);
      expect(result.signals).toContain("captcha:response-field");
    }
  });

  it("detects a 2FA / OTP prompt", () => {
    const result = detectPageState(
      page({
        url: "https://accounts.example/challenge",
        title: "Two-factor authentication",
        bodyText: "Enter your verification code from the authenticator app. It is a 6-digit code.",
        inputMeta: [{ type: "text", name: "otp", autocomplete: "one-time-code", placeholder: "Verification code" }],
      }),
    );

    expect(result.blocked).toBe(true);
    expect(result.reason).toBe("two_factor");
    expect(result.signals).toEqual(
      expect.arrayContaining(["two_factor:autocomplete-one-time-code", "two_factor:prompt"]),
    );
    expect(result.summary).toContain("Two-factor");
  });

  it("detects a Stripe card checkout as payment or confirmation", () => {
    const result = detectPageState(
      page({
        url: "https://flights.example/checkout",
        title: "Checkout",
        bodyText: "Payment details\nCard number\nReview and pay\nTotal $280",
        iframeSrcs: ["https://js.stripe.com/v3/elements-inner.html"],
        inputMeta: [{ name: "cardnumber", autocomplete: "cc-number", placeholder: "Card number" }],
      }),
    );

    expect(result.blocked).toBe(true);
    expect(result.reason).toBe("payment_or_confirmation");
    expect(result.signals).toEqual(
      expect.arrayContaining([
        "payment:iframe",
        "payment:card-field",
        "payment:heading-payment-details",
        "payment:heading-review-and-pay",
      ]),
    );
    expect(isSensitivePaymentField({ autocomplete: "cc-number" })).toBe(true);
    expect(isSensitivePaymentField({ name: "cardnumber", placeholder: "Card number" })).toBe(true);
    expect(isSensitivePaymentField({ name: "cvc", id: "card-cvc" })).toBe(true);
    expect(isSensitivePaymentField({ type: "password", name: "password", autocomplete: "current-password" })).toBe(false);
  });

  it("leaves a normal search results page unblocked", () => {
    const result = detectPageState(
      page({
        url: "https://html.duckduckgo.com/html/?q=flights+home",
        title: "flights home at DuckDuckGo",
        bodyText: "United flight home $280 departing 7:15 pm. Delta $320. JetBlue $350 at 9:40 pm.",
      }),
    );

    expect(result.blocked).toBe(false);
    expect(result.reason).toBeNull();
    expect(result.signals).toEqual([]);
    expect(result.summary).toBe("No block, captcha, two-factor, or payment step detected.");
  });
});

describe("payment guards", () => {
  const clear = detectPageState(page({ title: "Choose a fare", bodyText: "Three flights are listed." }));

  it("refuses payment and final booking submits", () => {
    expect(clear.blocked).toBe(false);
    for (const label of ["Pay now", "Complete purchase", "Confirm & Pay", "Finalize booking"]) {
      expect(isPaymentOrFinalSubmitAction(label, clear)).toBe(true);
      const guard = evaluatePaymentGuard(label, clear);
      expect(guard.stopped).toBe(true);
      expect(guard.reason).toBe("payment_or_confirmation");
      expect(guard.elementText).toBe(label);
      expect(guard.message).toContain("will not pay");
    }
    expect(isPaymentOrFinalSubmitAction("Show more flights", clear)).toBe(false);
    expect(evaluatePaymentGuard("Show more flights", clear).stopped).toBe(false);
  });
});

describe("extractPrices and extractTimes", () => {
  it("returns first-seen currency amounts and clock times", () => {
    expect(extractPrices("United $280 then Delta $320.50 and USD 199, then $280 again")).toEqual([
      "$280",
      "$320.50",
      "USD 199",
    ]);
    expect(extractTimes("Departs 6:00 pm, arrives 9:40 PM, or 18:05. Also 6:00 pm.")).toEqual([
      "6:00 pm",
      "9:40 PM",
      "18:05",
    ]);
  });
});
