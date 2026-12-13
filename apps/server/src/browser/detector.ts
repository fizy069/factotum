import type { BrowserTakeoverReason } from "@personal-assistant/shared";
import type {
  BlockDetectionResult,
  PaymentGuardResult,
} from "./types.js";

/** Visible page facts used by the pure block / payment detector. */
export interface PageDetectionInput {
  url: string;
  title: string;
  bodyText: string;
  httpStatus?: number;
  iframeSrcs: string[];
  inputMeta: Array<{
    type?: string;
    name?: string;
    id?: string;
    placeholder?: string;
    autocomplete?: string;
  }>;
}

export type InputFieldMeta = PageDetectionInput["inputMeta"][number];

interface Phrase {
  re: RegExp;
  signal: string;
}

const STRONG_SITE_PHRASES: Phrase[] = [
  { re: /just a moment\.{0,3}/i, signal: "site_blocked:cloudflare-just-a-moment" },
  { re: /checking your browser/i, signal: "site_blocked:cloudflare-checking-browser" },
  { re: /cf-browser-verification/i, signal: "site_blocked:cf-browser-verification" },
  { re: /cdn-cgi\/challenge-platform/i, signal: "site_blocked:cloudflare-challenge" },
  { re: /enable javascript and cookies to continue/i, signal: "site_blocked:enable-javascript-cookies" },
  { re: /bot detected/i, signal: "site_blocked:bot-detected" },
  { re: /unfortunately,\s*bots use duckduckgo/i, signal: "site_blocked:duckduckgo-bots" },
  { re: /perimeterx|px-captcha/i, signal: "site_blocked:perimeterx" },
  { re: /datadome|captcha-delivery\.com/i, signal: "site_blocked:datadome" },
  { re: /errors\.edgesuite\.net|reference\s*#\s*18\./i, signal: "site_blocked:akamai" },
];

const CAPTCHA_TEXT: Phrase[] = [
  { re: /i['’]m not a robot/i, signal: "captcha:im-not-a-robot" },
  { re: /complete the captcha/i, signal: "captcha:complete-the-captcha" },
  { re: /verify you are human/i, signal: "captcha:verify-human" },
  { re: /verify you(?:'|’)re a human/i, signal: "captcha:verify-human" },
];

const CAPTCHA_SRC: Phrase[] = [
  { re: /recaptcha/i, signal: "captcha:recaptcha" },
  { re: /hcaptcha\.com/i, signal: "captcha:hcaptcha" },
  { re: /challenges\.cloudflare\.com|turnstile/i, signal: "captcha:turnstile" },
  { re: /arkoselabs|funcaptcha/i, signal: "captcha:funcaptcha" },
  { re: /captcha-delivery\.com/i, signal: "captcha:datadome" },
];

const TWO_FACTOR_STRONG =
  /authenticator app|6[- ]digit code|two[- ]factor|one[- ]time (?:code|password)|enter (?:the |your )?(?:verification|security) code/i;
const TWO_FACTOR_WEAK = /\b(2fa|otp|mfa)\b|verification code/i;

const PAYMENT_IFRAME =
  /js\.stripe\.com|hooks\.stripe\.com|checkout\.stripe\.com|braintreegateway\.com|braintree-api\.com|checkoutshopper[^/\s]*\.adyen\.com|adyen\.com\/checkout|paypal\.com\/(?:smart|checkout|sdk)/i;

const PAYMENT_AUTOCOMPLETE =
  /^(?:cc-name|cc-given-name|cc-additional-name|cc-family-name|cc-number|cc-exp|cc-exp-month|cc-exp-year|cc-csc|cc-type)$/i;

const PAYMENT_FIELD =
  /card.?number|cc-number|cc-csc|credit.?card|\bcvv\b|\bcvc\b|card.?cvc|cc-exp|exp-date|ccmonth|ccyear|card[-_\s]?expir|(?<![A-Za-z0-9_])expir(?:y|ation)/i;

const PAYMENT_HEADINGS: Phrase[] = [
  { re: /payment details/i, signal: "payment:heading-payment-details" },
  { re: /review and pay/i, signal: "payment:heading-review-and-pay" },
  { re: /confirm and pay/i, signal: "payment:heading-confirm-and-pay" },
  { re: /complete booking/i, signal: "payment:heading-complete-booking" },
  { re: /card details/i, signal: "payment:heading-card-details" },
];

/** Button and link labels that pay, book, or confirm. */
const PAYMENT_OR_FINAL_ACTION =
  /pay now|complete purchase|place order|confirm (&|and) pay|submit payment|charge card|finalize booking|confirm booking|book now.*\$|reserve now/i;

/** Generic submit labels that are final once the page is already a checkout. */
const CHECKOUT_SUBMIT =
  /\b(?:submit|pay|confirm|place order|complete purchase|complete booking|checkout|book now|reserve now|continue|confirm booking)\b/i;

const PRICE_SOURCE =
  "(?:(?:USD|EUR|GBP|INR|CAD|AUD|JPY|Rs\\.?)\\s?)?[$€£¥₹]\\s?\\d{1,3}(?:[, ]\\d{3})*(?:\\.\\d{2})?|\\b(?:USD|EUR|GBP|INR|CAD|AUD|JPY|Rs\\.?)\\s?\\d{1,3}(?:[, ]\\d{3})*(?:\\.\\d{2})?\\b";

const TIME_SOURCE =
  "\\b(?:[01]?\\d|2[0-3]):[0-5]\\d(?:\\s?(?:a\\.m\\.|p\\.m\\.|am|pm))?\\b|\\b(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?\\s?(?:a\\.m\\.|p\\.m\\.|am|pm)\\b";

const BLOCKED_HTTP = new Set([403, 429, 503]);

/**
 * Classifies a page as captcha, 2FA, payment, a site block, or clear.
 * Captcha wins over 2FA, then payment, then a vendor/HTTP block.
 */
export function detectPageState(input: PageDetectionInput): BlockDetectionResult {
  const groups: Array<{ reason: BrowserTakeoverReason; signals: string[] }> = [
    { reason: "captcha", signals: collectCaptchaSignals(input) },
    { reason: "two_factor", signals: collectTwoFactorSignals(input) },
    { reason: "payment_or_confirmation", signals: collectPaymentSignals(input) },
    { reason: "site_blocked", signals: collectSiteBlockSignals(input) },
  ];
  const matched = groups.filter((group) => group.signals.length > 0);
  const winner = matched[0];
  const reason = winner?.reason ?? null;
  const signals = matched.flatMap((group) => group.signals);
  return {
    blocked: reason !== null,
    reason,
    signals,
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    summary: summaryFor(reason, signals, input.httpStatus),
  };
}

/**
 * True when clicking this control would pay, place the order, or confirm the booking.
 * Also true for a checkout submit once the page itself is a payment step.
 */
export function isPaymentOrFinalSubmitAction(
  elementText: string,
  pageDetection: BlockDetectionResult,
): boolean {
  const text = normalizeActionText(elementText);
  if (!text) return false;
  if (PAYMENT_OR_FINAL_ACTION.test(text)) return true;
  const onPaymentPage =
    pageDetection.reason === "payment_or_confirmation" ||
    pageDetection.signals.some((signal) => signal.startsWith("payment:"));
  return onPaymentPage && CHECKOUT_SUBMIT.test(text);
}

/** Structured stop decision for a click or submit. Does not perform the action. */
export function evaluatePaymentGuard(
  elementText: string,
  pageDetection: BlockDetectionResult,
): PaymentGuardResult {
  const normalized = normalizeActionText(elementText).slice(0, 180);
  const stopped = isPaymentOrFinalSubmitAction(normalized, pageDetection);
  return {
    stopped,
    reason: stopped ? "payment_or_confirmation" : null,
    elementText: normalized,
    message: stopped
      ? `Stopped before clicking "${normalized || "this control"}" because it reaches payment or final confirmation. The assistant will not pay, book, or confirm.`
      : "The action is not a payment or final confirmation.",
  };
}

/** True for card number, CSC, or expiration fields. Password fields are not payment fields. */
export function isSensitivePaymentField(meta: InputFieldMeta): boolean {
  const autocomplete = meta.autocomplete ?? "";
  if (PAYMENT_AUTOCOMPLETE.test(autocomplete)) return true;
  const blob = `${meta.name ?? ""} ${meta.id ?? ""} ${meta.placeholder ?? ""} ${autocomplete}`;
  return PAYMENT_FIELD.test(blob);
}

/** Currency amounts visible in page text, in first-seen order. */
export function extractPrices(text: string, limit = 30): string[] {
  return uniqueMatches(text, PRICE_SOURCE, "gi", limit);
}

/** Clock times visible in page text, in first-seen order. */
export function extractTimes(text: string, limit = 30): string[] {
  return uniqueMatches(text, TIME_SOURCE, "gi", limit);
}

function collectSiteBlockSignals(input: PageDetectionInput): string[] {
  const haystack = haystackOf(input);
  const signals: string[] = [];
  let matched = false;
  for (const phrase of STRONG_SITE_PHRASES) {
    if (!phrase.re.test(haystack)) continue;
    signals.push(phrase.signal);
    matched = true;
  }

  const accessDenied = /access denied/i.test(haystack);
  const shortPage = input.bodyText.trim().length > 0 && input.bodyText.trim().length < 4_000;
  const blockedStatus = input.httpStatus !== undefined && BLOCKED_HTTP.has(input.httpStatus);
  if (accessDenied && (blockedStatus || shortPage || /access denied/i.test(input.title) || matched)) {
    signals.push("site_blocked:access-denied");
    matched = true;
  }

  const challengeText =
    /forbidden|too many requests|service unavailable|unusual traffic|rate limit|captcha|cloudflare|just a moment|checking your browser|enable javascript|bot detected|access denied/i.test(
      haystack,
    );
  if (blockedStatus && (matched || challengeText)) {
    signals.push(`site_blocked:http-${input.httpStatus}`);
    matched = true;
  }

  return matched ? signals : [];
}

function collectCaptchaSignals(input: PageDetectionInput): string[] {
  const signals: string[] = [];
  const text = `${input.title}\n${input.bodyText}`;
  for (const phrase of CAPTCHA_TEXT) {
    if (phrase.re.test(text)) signals.push(phrase.signal);
  }
  for (const src of input.iframeSrcs) {
    for (const phrase of CAPTCHA_SRC) {
      if (phrase.re.test(src)) signals.push(phrase.signal);
    }
  }
  for (const field of input.inputMeta) {
    const blob = `${field.name ?? ""} ${field.id ?? ""}`;
    if (/g-recaptcha-response|h-captcha-response|cf-turnstile-response/i.test(blob)) {
      signals.push("captcha:response-field");
    }
  }
  return dedupe(signals);
}

function collectTwoFactorSignals(input: PageDetectionInput): string[] {
  const text = `${input.title}\n${input.bodyText}`;
  const top = `${input.title}\n${input.bodyText.slice(0, 1_200)}`;
  const signals: string[] = [];
  let oneTimeCode = false;
  let hintField = false;

  for (const field of input.inputMeta) {
    const autocomplete = field.autocomplete ?? "";
    const blob = `${field.type ?? ""} ${field.name ?? ""} ${field.id ?? ""} ${field.placeholder ?? ""} ${autocomplete}`;
    if (/one-time-code/i.test(autocomplete)) {
      oneTimeCode = true;
      signals.push("two_factor:autocomplete-one-time-code");
    }
    if (/otp|totp|\bmfa\b|\b2fa\b|one-time-code|one_time|verification.?code|auth-?code/i.test(blob)) {
      hintField = true;
      signals.push("two_factor:input-hint");
    }
  }

  const strongTop = TWO_FACTOR_STRONG.test(top);
  const strongText = TWO_FACTOR_STRONG.test(text);
  const weakText = TWO_FACTOR_WEAK.test(text);
  if (strongText || strongTop) signals.push("two_factor:prompt");
  if (weakText) signals.push("two_factor:text");

  const matched = oneTimeCode || (hintField && (strongText || weakText)) || strongTop;
  return matched ? dedupe(signals) : [];
}

function collectPaymentSignals(input: PageDetectionInput): string[] {
  const signals: string[] = [];
  for (const src of input.iframeSrcs) {
    if (PAYMENT_IFRAME.test(src)) signals.push("payment:iframe");
  }
  for (const field of input.inputMeta) {
    if (!isSensitivePaymentField(field)) continue;
    signals.push("payment:card-field");
    break;
  }
  const headingSource = `${input.title}\n${input.bodyText.slice(0, 2_000)}`;
  for (const heading of PAYMENT_HEADINGS) {
    if (heading.re.test(headingSource)) signals.push(heading.signal);
  }
  return dedupe(signals);
}

function haystackOf(input: PageDetectionInput): string {
  return [input.url, input.title, input.bodyText.slice(0, 8_000), ...input.iframeSrcs].join("\n");
}

function summaryFor(
  reason: BrowserTakeoverReason | null,
  signals: string[],
  httpStatus: number | undefined,
): string {
  if (!reason) return "No block, captcha, two-factor, or payment step detected.";
  const detail = signals.length > 0 ? ` (${signals.join(", ")})` : "";
  const status = httpStatus !== undefined ? ` HTTP ${httpStatus}.` : "";
  switch (reason) {
    case "captcha":
      return `CAPTCHA is blocking the page${detail}.${status}`;
    case "two_factor":
      return `Two-factor authentication is required${detail}.${status}`;
    case "payment_or_confirmation":
      return `Payment or final confirmation step${detail}.${status}`;
    case "site_blocked":
      return `The site blocked the automated browser${detail}.${status}`;
    case "login_required":
      return `Sign-in is required${detail}.${status}`;
    case "manual":
      return `The browser is paused for you${detail}.${status}`;
    default: {
      const neverReason: never = reason;
      return `Automation paused${detail}. ${String(neverReason)}`;
    }
  }
}

function normalizeActionText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

function uniqueMatches(text: string, source: string, flags: string, limit: number): string[] {
  const re = new RegExp(source, flags.includes("g") ? flags : `${flags}g`);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(re)) {
    const value = match[0]?.replace(/\s+/g, " ").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(value);
    if (found.length >= limit) break;
  }
  return found;
}
