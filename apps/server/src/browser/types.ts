import type {
  BrowserTakeoverReason,
  BrowserTakeoverSession,
} from "@personal-assistant/shared";

/** Persistent-browser settings for one server process. */
export interface BrowserManagerConfig {
  dataDir: string;
  headless: boolean;
  defaultTimeoutMs?: number;
  viewport?: { width: number; height: number };
}

/**
 * Looks up a decrypted login for a site.
 * Callers must never log or return the password or username.
 */
export interface CredentialVaultProvider {
  getDecryptedCredentialForDomain(
    userId: string,
    domain: string,
  ): {
    id: string;
    domain: string;
    label: string;
    username: string;
    password: string;
  } | null;
}

/** Persists the live takeover record the Expo app subscribes to. */
export interface TakeoverStore {
  upsertTakeover(session: BrowserTakeoverSession): BrowserTakeoverSession;
  getActiveTakeover(taskId: string): BrowserTakeoverSession | null;
  deactivateTakeover(taskId: string): void;
}

/** Pushes a takeover create/update to the signed-in user. */
export type TakeoverNotifier = (
  userId: string,
  session: BrowserTakeoverSession,
) => Promise<void>;

/** Why automation should stop and hand the page to the user. */
export interface BlockDetectionResult {
  blocked: boolean;
  reason: BrowserTakeoverReason | null;
  signals: string[];
  httpStatus?: number;
  summary: string;
}

/** A control the agent can click or fill, addressed by `selector`. */
export interface InteractiveElement {
  index: number;
  tag: string;
  role?: string;
  text: string;
  selector: string;
  type?: string;
  href?: string;
  placeholder?: string;
  name?: string;
}

/** What the agent sees after a navigation, click, or inspection. */
export interface BrowserPageSnapshot {
  url: string;
  title: string;
  httpStatus?: number;
  textExcerpt: string;
  links: Array<{ text: string; href: string }>;
  pricesFound: string[];
  timesFound: string[];
  interactiveElements: InteractiveElement[];
  detection: BlockDetectionResult;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  query: string;
  results: WebSearchResult[];
  blocked: boolean;
  blockedReason?: string;
}

/**
 * Structured failure when a click or submit would pay, book, or confirm.
 * Thrown for payment-field fills. Clicks return this information instead of throwing.
 */
export class BookingStopError extends Error {
  readonly reason = "payment_or_confirmation" as const;
  readonly elementText: string;
  readonly url: string;
  readonly pageTitle: string;

  constructor(details: {
    elementText: string;
    url: string;
    pageTitle: string;
    message?: string;
  }) {
    super(
      details.message ??
        `Stopped before payment or final confirmation on ${details.url}. The assistant will not pay, book, or confirm.`,
    );
    this.name = "BookingStopError";
    this.elementText = details.elementText;
    this.url = details.url;
    this.pageTitle = details.pageTitle;
  }
}

/** Decision recorded before an automated click or submit runs. */
export interface PaymentGuardResult {
  stopped: boolean;
  reason: "payment_or_confirmation" | null;
  elementText: string;
  message: string;
}
