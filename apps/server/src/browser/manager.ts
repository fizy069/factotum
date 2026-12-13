import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext, type Locator, type Page, type Response } from "playwright";
import type {
  BrowserInputEvent,
  BrowserTakeoverReason,
  BrowserTakeoverSession,
} from "@personal-assistant/shared";
import {
  detectPageState,
  evaluatePaymentGuard,
  extractPrices,
  extractTimes,
  isSensitivePaymentField,
  type InputFieldMeta,
  type PageDetectionInput,
} from "./detector.js";
import {
  BookingStopError,
  type BrowserManagerConfig,
  type BrowserPageSnapshot,
  type CredentialVaultProvider,
  type InteractiveElement,
  type TakeoverNotifier,
  type TakeoverStore,
  type WebSearchResponse,
  type WebSearchResult,
} from "./types.js";

const CHROME_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const DEFAULT_TIMEOUT_MS = 30_000;
const TEXT_EXCERPT_LIMIT = 6_000;
const LINK_LIMIT = 40;
const INTERACTIVE_LIMIT = 50;

const AUTO_TAKEOVER_REASONS = new Set<BrowserTakeoverReason>([
  "captcha",
  "two_factor",
  "site_blocked",
  "payment_or_confirmation",
]);

const USERNAME_SELECTORS = [
  'input[autocomplete="username"]',
  'input[autocomplete="email"]',
  'input[type="email"]',
  'input[name="username"]',
  'input[name="email"]',
  'input[id="username"]',
  'input[id="email"]',
  'input[type="text"]',
];

interface UserSession {
  context: BrowserContext;
  page: Page;
  lastUsedAt: number;
  lastHttpStatus?: number;
  lastStatusUrl?: string;
}

interface RawExtract {
  title: string;
  text: string;
  links: Array<{ text: string; href: string }>;
  interactiveElements: InteractiveElement[];
  iframeSrcs: string[];
  inputMeta: PageDetectionInput["inputMeta"];
}

interface SearchAttempt {
  snapshot: BrowserPageSnapshot | null;
  results: WebSearchResult[];
  error: unknown;
}

/**
 * One persistent Playwright profile per user, with live takeover for the Expo app.
 * Automation stops at captchas, 2FA, site blocks, and payment or final confirmation.
 */
export class BrowserManager {
  private readonly sessions = new Map<string, UserSession>();
  /** In-flight launches, so two callers cannot open the same profile twice. */
  private readonly opening = new Map<string, Promise<UserSession>>();
  /** Serializes page operations per user so two navigations cannot abort each other. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly operationStorage = new AsyncLocalStorage<string>();

  private readonly config: BrowserManagerConfig;
  private readonly credentialVault: CredentialVaultProvider;
  private readonly takeoverStore: TakeoverStore;
  private readonly onTakeoverUpdated: TakeoverNotifier | undefined;

  constructor(options: {
    config: BrowserManagerConfig;
    credentialVault: CredentialVaultProvider;
    takeoverStore: TakeoverStore;
    onTakeoverUpdated?: TakeoverNotifier;
  }) {
    this.config = options.config;
    this.credentialVault = options.credentialVault;
    this.takeoverStore = options.takeoverStore;
    this.onTakeoverUpdated = options.onTakeoverUpdated;
  }

  /** Opens `url` and returns a snapshot. Starts a takeover when the page is blocked. */
  async openUrl(userId: string, taskId: string, url: string): Promise<BrowserPageSnapshot> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.openUrl(userId, taskId, url));
    }
    assertHttpUrl(url);
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const response = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: this.timeout(),
    });
    await this.settle(page);
    const httpStatus = response?.status();
    this.rememberStatus(session, page, httpStatus);
    const snapshot = await this.captureSnapshot(page, httpStatus);
    await this.maybeAutoTakeover(userId, taskId, snapshot);
    session.lastUsedAt = Date.now();
    return snapshot;
  }

  /**
   * Searches DuckDuckGo HTML in the user's browser, then lite DuckDuckGo if that
   * page is blocked or has no parsed results.
   */
  async searchWeb(
    userId: string,
    taskId: string,
    query: string,
    maxResults = 8,
  ): Promise<WebSearchResponse> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.searchWeb(userId, taskId, query, maxResults));
    }
    const limit = normalizeResultLimit(maxResults);
    const hadTakeover = this.takeoverStore.getActiveTakeover(taskId) !== null;
    const htmlUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const liteUrl = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;

    const first = await this.trySearch(userId, taskId, htmlUrl, limit);
    if (first.snapshot && !first.snapshot.detection.blocked && first.results.length > 0) {
      return { query, results: first.results, blocked: false };
    }

    const second = await this.trySearch(userId, taskId, liteUrl, limit);
    if (!first.snapshot && !second.snapshot) {
      const reason = second.error ?? first.error;
      throw reason instanceof Error ? reason : new Error("Web search failed.");
    }

    const snapshot = second.snapshot ?? first.snapshot;
    const results = second.results.length > 0 ? second.results : first.results;
    if (!snapshot || snapshot.detection.blocked) {
      return {
        query,
        results,
        blocked: true,
        blockedReason:
          snapshot?.detection.summary ??
          first.snapshot?.detection.summary ??
          "Search was blocked.",
      };
    }

    if (!hadTakeover) await this.releaseRecoveredTakeover(userId, taskId);
    return { query, results, blocked: false };
  }

  /** Snapshot of the user's current page without navigating. */
  async inspectCurrentPage(userId: string): Promise<BrowserPageSnapshot> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.inspectCurrentPage(userId));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    session.lastUsedAt = Date.now();
    return this.captureSnapshot(page, this.statusFor(session, page));
  }

  /**
   * Clicks a CSS selector or accessible text.
   * Payment and final confirmation controls are not clicked.
   */
  async clickElement(
    userId: string,
    taskId: string,
    selectorOrText: string,
  ): Promise<{
    snapshot: BrowserPageSnapshot;
    stoppedForPaymentOrConfirmation: boolean;
    takeover?: BrowserTakeoverSession;
  }> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.clickElement(userId, taskId, selectorOrText));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const locator = await this.findLocator(page, selectorOrText);
    const elementText = await this.readElementText(locator);
    const preview = await this.captureSnapshot(page, this.statusFor(session, page));
    const guard = evaluatePaymentGuard(elementText, preview.detection);
    if (guard.stopped) {
      const stop = new BookingStopError({
        elementText: guard.elementText,
        url: preview.url,
        pageTitle: preview.title,
        message: guard.message,
      });
      const takeover = await this.startTakeover(
        userId,
        taskId,
        "payment_or_confirmation",
        `${stop.message} Finish this step in the live browser if you want to continue.`,
      );
      return { snapshot: preview, stoppedForPaymentOrConfirmation: true, takeover };
    }

    let httpStatus: number | undefined;
    const onResponse = (response: Response): void => {
      if (!response.request().isNavigationRequest()) return;
      if (response.frame() !== page.mainFrame()) return;
      httpStatus = response.status();
    };
    page.on("response", onResponse);
    try {
      await locator.click({ timeout: this.timeout() });
      await delay(200);
      const landed = await this.activePage(session);
      await this.settle(landed);
      this.rememberStatus(session, landed, httpStatus);
      const snapshot = await this.captureSnapshot(
        landed,
        httpStatus ?? this.statusFor(session, landed),
      );
      const takeover = await this.maybeAutoTakeover(userId, taskId, snapshot);
      session.lastUsedAt = Date.now();
      return {
        snapshot,
        stoppedForPaymentOrConfirmation: false,
        ...(takeover ? { takeover } : {}),
      };
    } finally {
      page.off("response", onResponse);
    }
  }

  /** Fills a non-secret field. Card fields and passwords are refused. */
  async fillField(
    userId: string,
    taskId: string,
    selector: string,
    value: string,
    pressEnter = false,
  ): Promise<BrowserPageSnapshot> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.fillField(userId, taskId, selector, value, pressEnter));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) {
      throw new Error(`Could not find a field matching "${selector}".`);
    }
    const meta = await this.readFieldMeta(locator);
    if ((meta.type ?? "").toLowerCase() === "password") {
      throw new Error(
        "Refusing to fill a password field. Use saved credentials or take over the browser to sign in.",
      );
    }
    if (isSensitivePaymentField(meta)) {
      const preview = await this.captureSnapshot(page, this.statusFor(session, page));
      const stop = new BookingStopError({
        elementText: meta.placeholder || meta.name || meta.autocomplete || "payment field",
        url: preview.url,
        pageTitle: preview.title,
        message: "Stopped before filling a card or payment field. The assistant will not enter payment details.",
      });
      await this.startTakeover(userId, taskId, "payment_or_confirmation", stop.message);
      throw stop;
    }
    if (pressEnter) {
      const preview = await this.captureSnapshot(page, this.statusFor(session, page));
      const guard = evaluatePaymentGuard("submit", preview.detection);
      if (guard.stopped) {
        const stop = new BookingStopError({
          elementText: guard.elementText,
          url: preview.url,
          pageTitle: preview.title,
          message: "Stopped before pressing Enter on a payment or confirmation form. The assistant will not submit it.",
        });
        await this.startTakeover(userId, taskId, "payment_or_confirmation", stop.message);
        throw stop;
      }
    }

    await locator.fill(value, { timeout: this.timeout() });
    if (pressEnter) {
      await locator.press("Enter");
      await this.settle(page);
    }
    const snapshot = await this.captureSnapshot(page, this.statusFor(session, page));
    await this.maybeAutoTakeover(userId, taskId, snapshot);
    session.lastUsedAt = Date.now();
    return snapshot;
  }

  /**
   * Types a saved login inside Playwright.
   * The password and decrypted username are never returned or logged.
   */
  async fillSavedCredentials(
    userId: string,
    taskId: string,
    opts?: {
      domain?: string;
      usernameSelector?: string;
      passwordSelector?: string;
      submitSelector?: string;
    },
  ): Promise<{
    filled: boolean;
    domain: string;
    label?: string;
    snapshot?: BrowserPageSnapshot;
    message: string;
  }> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.fillSavedCredentials(userId, taskId, opts));
    }
    const explicitDomain = domainFrom(opts?.domain ?? "");
    let credential = explicitDomain
      ? this.credentialVault.getDecryptedCredentialForDomain(userId, explicitDomain)
      : null;
    if (explicitDomain && !credential) {
      return {
        filled: false,
        domain: explicitDomain,
        message: `No saved credentials found for ${explicitDomain}. Add them in Settings -> Credentials or take over the browser to sign in.`,
      };
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const domain = explicitDomain || hostnameOf(page.url()) || "this site";
    if (!credential) credential = this.credentialVault.getDecryptedCredentialForDomain(userId, domain);
    if (!credential) {
      return {
        filled: false,
        domain,
        message: `No saved credentials found for ${domain}. Add them in Settings -> Credentials or take over the browser to sign in.`,
      };
    }

    const label =
      credential.label &&
      credential.label !== credential.username &&
      credential.label !== credential.password
        ? credential.label
        : "";
    const usernameLocator = await this.findCredentialField(page, opts?.usernameSelector, USERNAME_SELECTORS);
    const passwordLocator = await this.findCredentialField(
      page,
      opts?.passwordSelector,
      ['input[type="password"]'],
    );
    if (!usernameLocator || !passwordLocator) {
      return {
        filled: false,
        domain,
        ...(label ? { label } : {}),
        message: `Saved credentials exist for ${domain}, but the username or password field was not found on this page.`,
      };
    }

    // Secrets are handed only to Playwright. Do not copy them into the result or logs.
    await usernameLocator.fill(credential.username, { timeout: this.timeout() });
    await passwordLocator.fill(credential.password, { timeout: this.timeout() });

    let submitNote = "";
    if (opts?.submitSelector) {
      const submit = page.locator(opts.submitSelector).first();
      if ((await submit.count()) === 0) {
        submitNote = " The submit control was not found, so the form was not submitted.";
      } else {
        const submitText = await this.readElementText(submit);
        const detection = detectPageState(
          await this.detectionInput(page, this.statusFor(session, page)),
        );
        const guard = evaluatePaymentGuard(submitText, detection);
        if (guard.stopped) {
          const stop = new BookingStopError({
            elementText: guard.elementText,
            url: page.url(),
            pageTitle: await page.title().catch(() => ""),
            message: guard.message,
          });
          await this.startTakeover(
            userId,
            taskId,
            "payment_or_confirmation",
            `${stop.message} Finish this step in the live browser if you want to continue.`,
          );
          submitNote = " Stopped before a payment or confirmation submit.";
        } else {
          await submit.click({ timeout: this.timeout() });
          await this.settle(page);
        }
      }
    }

    const landed = await this.activePage(session);
    const snapshot = await this.captureSnapshot(landed, this.statusFor(session, landed));
    await this.maybeAutoTakeover(userId, taskId, snapshot);
    session.lastUsedAt = Date.now();
    return {
      filled: true,
      domain,
      ...(label ? { label } : {}),
      snapshot,
      message: `Filled saved credentials for ${domain}.${submitNote}`,
    };
  }

  /** Pauses automation and asks the user to continue in the live browser. */
  async handoffToUser(
    userId: string,
    taskId: string,
    reason: BrowserTakeoverReason,
    instruction: string,
  ): Promise<BrowserTakeoverSession> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.handoffToUser(userId, taskId, reason, instruction));
    }
    return this.startTakeover(userId, taskId, reason, instruction);
  }

  /** Opens or updates the active takeover for this task. */
  async startTakeover(
    userId: string,
    taskId: string,
    reason: BrowserTakeoverReason,
    instruction: string,
  ): Promise<BrowserTakeoverSession> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.startTakeover(userId, taskId, reason, instruction));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const existing = this.takeoverStore.getActiveTakeover(taskId);
    if (existing && existing.userId !== userId) {
      throw new Error("Active takeover for this task belongs to a different user.");
    }
    const viewport = page.viewportSize() ?? this.viewport();
    const record: BrowserTakeoverSession = {
      id: existing?.id ?? randomUUID(),
      taskId,
      userId,
      active: true,
      reason,
      instruction,
      currentUrl: page.url(),
      pageTitle: await page.title().catch(() => ""),
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      updatedAt: new Date().toISOString(),
    };
    const saved = this.takeoverStore.upsertTakeover(record);
    if (this.onTakeoverUpdated) await this.onTakeoverUpdated(userId, saved);
    session.lastUsedAt = Date.now();
    return saved;
  }

  /** JPEG frame for the mobile and web takeover view. */
  async getScreenshot(userId: string): Promise<{
    imageBase64: string;
    mimeType: "image/jpeg";
    url: string;
    title: string;
    viewportWidth: number;
    viewportHeight: number;
  }> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.getScreenshot(userId));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    session.lastUsedAt = Date.now();
    return this.takeScreenshot(page);
  }

  /** Applies one live pointer, keyboard, or navigation event from the user. */
  async handleTakeoverInput(
    userId: string,
    taskId: string,
    input: BrowserInputEvent,
  ): Promise<{
    url: string;
    title: string;
    imageBase64: string;
    mimeType: "image/jpeg";
    viewportWidth: number;
    viewportHeight: number;
  }> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.handleTakeoverInput(userId, taskId, input));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    switch (input.type) {
      case "click":
        await page.mouse.click(input.x, input.y);
        await this.settle(page);
        break;
      case "type":
        await page.keyboard.type(input.text);
        await delay(80);
        break;
      case "key":
        await page.keyboard.press(input.key);
        await delay(80);
        break;
      case "scroll":
        await page.mouse.wheel(input.deltaX, input.deltaY);
        await delay(80);
        break;
      case "navigate": {
        assertHttpUrl(input.url);
        const response = await page.goto(input.url, {
          waitUntil: "domcontentloaded",
          timeout: this.timeout(),
        });
        await this.settle(page);
        this.rememberStatus(session, page, response?.status());
        break;
      }
      case "back": {
        const response = await page
          .goBack({ waitUntil: "domcontentloaded", timeout: this.timeout() })
          .catch(() => null);
        await this.settle(page);
        this.rememberStatus(session, page, response?.status());
        break;
      }
      case "reload": {
        const response = await page.reload({
          waitUntil: "domcontentloaded",
          timeout: this.timeout(),
        });
        await this.settle(page);
        this.rememberStatus(session, page, response?.status());
        break;
      }
      default: {
        const neverInput: never = input;
        throw new Error(`Unsupported takeover input: ${JSON.stringify(neverInput)}`);
      }
    }

    const landed = await this.activePage(session);
    await this.touchTakeover(userId, taskId, landed);
    session.lastUsedAt = Date.now();
    const shot = await this.takeScreenshot(landed);
    return {
      url: shot.url,
      title: shot.title,
      imageBase64: shot.imageBase64,
      mimeType: shot.mimeType,
      viewportWidth: shot.viewportWidth,
      viewportHeight: shot.viewportHeight,
    };
  }

  /** Ends the takeover and returns the page the user left for the agent. */
  async completeTakeover(userId: string, taskId: string): Promise<BrowserPageSnapshot> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.completeTakeover(userId, taskId));
    }
    const session = await this.ensureSession(userId);
    const page = await this.activePage(session);
    const active = this.takeoverStore.getActiveTakeover(taskId);
    if (active && active.userId !== userId) {
      throw new Error("Active takeover for this task belongs to a different user.");
    }
    const snapshot = await this.captureSnapshot(page, this.statusFor(session, page));
    this.takeoverStore.deactivateTakeover(taskId);
    if (active && this.onTakeoverUpdated) {
      const viewport = page.viewportSize() ?? this.viewport();
      await this.onTakeoverUpdated(userId, {
        ...active,
        active: false,
        currentUrl: snapshot.url,
        pageTitle: snapshot.title,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        updatedAt: new Date().toISOString(),
      });
    }
    session.lastUsedAt = Date.now();
    return snapshot;
  }

  async closeUserBrowser(userId: string): Promise<void> {
    if (this.operationStorage.getStore() !== userId) {
      return this.enqueue(userId, () => this.closeUserBrowser(userId));
    }
    const pending = this.opening.get(userId);
    if (pending) await pending.catch(() => undefined);
    const session = this.sessions.get(userId);
    this.sessions.delete(userId);
    if (session) await session.context.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    const queued = [...this.tails.values()];
    await Promise.all(queued.map((job) => job.catch(() => undefined)));
    const pending = [...this.opening.values()];
    await Promise.all(pending.map((job) => job.catch(() => undefined)));
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map((session) => session.context.close().catch(() => undefined)));
  }

  private enqueue<T>(userId: string, job: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(userId) ?? Promise.resolve();
    const run = previous.then(
      () => this.operationStorage.run(userId, job),
      () => this.operationStorage.run(userId, job),
    );
    this.tails.set(
      userId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async ensureSession(userId: string): Promise<UserSession> {
    const current = this.sessions.get(userId);
    if (current && this.isUsable(current)) {
      current.lastUsedAt = Date.now();
      return current;
    }

    const pending = this.opening.get(userId);
    if (pending) {
      const session = await pending;
      session.lastUsedAt = Date.now();
      return session;
    }

    if (current) {
      this.sessions.delete(userId);
      void current.context.close().catch(() => undefined);
    }

    const launch = this.openLocked(userId);
    this.opening.set(userId, launch);
    try {
      return await launch;
    } finally {
      if (this.opening.get(userId) === launch) this.opening.delete(userId);
    }
  }

  private async openLocked(userId: string): Promise<UserSession> {
    const session = await this.launchSession(userId);
    this.sessions.set(userId, session);
    session.lastUsedAt = Date.now();
    return session;
  }

  private async launchSession(userId: string): Promise<UserSession> {
    const profileDir = join(this.config.dataDir, "browser-profiles", sanitizeUserId(userId));
    await mkdir(profileDir, { recursive: true });
    const viewport = this.viewport();
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: this.config.headless,
      viewport,
      userAgent: CHROME_USER_AGENT,
      locale: "en-US",
    });
    const timeout = this.timeout();
    context.setDefaultTimeout(timeout);
    context.setDefaultNavigationTimeout(timeout);
    const existing = context.pages().find((candidate) => !candidate.isClosed());
    const page = existing ?? (await context.newPage());
    const session: UserSession = { context, page, lastUsedAt: Date.now() };
    context.on("page", (next) => {
      if (!next.isClosed()) session.page = next;
    });
    context.on("close", () => {
      if (this.sessions.get(userId)?.context === context) this.sessions.delete(userId);
    });
    return session;
  }

  private isUsable(session: UserSession): boolean {
    try {
      const browser = session.context.browser();
      return Boolean(browser?.isConnected());
    } catch {
      return false;
    }
  }

  private async activePage(session: UserSession): Promise<Page> {
    if (!session.page.isClosed()) return session.page;
    const next = session.context.pages().find((candidate) => !candidate.isClosed());
    session.page = next ?? (await session.context.newPage());
    return session.page;
  }

  private async trySearch(
    userId: string,
    taskId: string,
    url: string,
    limit: number,
  ): Promise<SearchAttempt> {
    try {
      const snapshot = await this.openUrl(userId, taskId, url);
      if (snapshot.detection.blocked) return { snapshot, results: [], error: null };
      const session = await this.ensureSession(userId);
      const page = await this.activePage(session);
      const raw: unknown = await page.evaluate(searchResultsScript(limit));
      return { snapshot, results: parseSearchResults(raw, limit), error: null };
    } catch (error) {
      return { snapshot: null, results: [], error };
    }
  }

  private async captureSnapshot(page: Page, httpStatus?: number): Promise<BrowserPageSnapshot> {
    const extracted = parseExtract(await page.evaluate(PAGE_EXTRACT_SCRIPT));
    const title = extracted.title || (await page.title().catch(() => ""));
    const detection = detectPageState({
      url: page.url(),
      title,
      bodyText: extracted.text,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      iframeSrcs: extracted.iframeSrcs,
      inputMeta: extracted.inputMeta,
    });
    return {
      url: page.url(),
      title,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      textExcerpt: extracted.text.slice(0, TEXT_EXCERPT_LIMIT),
      links: extracted.links.slice(0, LINK_LIMIT),
      pricesFound: extractPrices(extracted.text),
      timesFound: extractTimes(extracted.text),
      interactiveElements: extracted.interactiveElements
        .slice(0, INTERACTIVE_LIMIT)
        .map((element, index) => ({ ...element, index })),
      detection,
    };
  }

  private async detectionInput(page: Page, httpStatus?: number): Promise<PageDetectionInput> {
    const extracted = parseExtract(await page.evaluate(PAGE_EXTRACT_SCRIPT));
    return {
      url: page.url(),
      title: extracted.title || (await page.title().catch(() => "")),
      bodyText: extracted.text,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      iframeSrcs: extracted.iframeSrcs,
      inputMeta: extracted.inputMeta,
    };
  }

  private async maybeAutoTakeover(
    userId: string,
    taskId: string,
    snapshot: BrowserPageSnapshot,
  ): Promise<BrowserTakeoverSession | undefined> {
    const reason = snapshot.detection.reason;
    if (!snapshot.detection.blocked || !reason || !AUTO_TAKEOVER_REASONS.has(reason)) return undefined;
    return this.startTakeover(userId, taskId, reason, instructionFor(reason, snapshot.detection.summary));
  }

  private async touchTakeover(userId: string, taskId: string, page: Page): Promise<void> {
    const active = this.takeoverStore.getActiveTakeover(taskId);
    if (!active || active.userId !== userId) return;
    const viewport = page.viewportSize() ?? this.viewport();
    const updated = this.takeoverStore.upsertTakeover({
      ...active,
      currentUrl: page.url(),
      pageTitle: await page.title().catch(() => active.pageTitle),
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      updatedAt: new Date().toISOString(),
    });
    if (this.onTakeoverUpdated) await this.onTakeoverUpdated(userId, updated);
  }

  private async releaseRecoveredTakeover(userId: string, taskId: string): Promise<void> {
    const active = this.takeoverStore.getActiveTakeover(taskId);
    if (!active || active.userId !== userId) return;
    const session = this.sessions.get(userId);
    const page = session ? await this.activePage(session).catch(() => null) : null;
    this.takeoverStore.deactivateTakeover(taskId);
    if (!this.onTakeoverUpdated) return;
    await this.onTakeoverUpdated(userId, {
      ...active,
      active: false,
      currentUrl: page?.url() ?? active.currentUrl,
      pageTitle: page ? await page.title().catch(() => active.pageTitle) : active.pageTitle,
      updatedAt: new Date().toISOString(),
    });
  }

  private async takeScreenshot(page: Page): Promise<{
    imageBase64: string;
    mimeType: "image/jpeg";
    url: string;
    title: string;
    viewportWidth: number;
    viewportHeight: number;
  }> {
    const viewport = page.viewportSize() ?? this.viewport();
    const image = await page.screenshot({ type: "jpeg", quality: 70, scale: "css" });
    return {
      imageBase64: image.toString("base64"),
      mimeType: "image/jpeg",
      url: page.url(),
      title: await page.title().catch(() => ""),
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    };
  }

  private async findLocator(page: Page, selectorOrText: string): Promise<Locator> {
    const query = selectorOrText.trim();
    if (!query) throw new Error("Element selector or text is empty.");
    if (looksLikeSelector(query)) {
      let css: Locator;
      try {
        css = page.locator(query).first();
      } catch {
        throw new Error(`Invalid element selector: ${query}`);
      }
      if ((await css.count()) === 0) throw new Error(`Could not find an element matching "${query}".`);
      return css;
    }

    const candidates = [
      page.getByRole("button", { name: query, exact: true }).first(),
      page.getByRole("link", { name: query, exact: true }).first(),
      page.getByText(query, { exact: true }).first(),
      page.getByRole("button", { name: query }).first(),
      page.getByRole("link", { name: query }).first(),
      page.getByText(query).first(),
    ];
    for (const candidate of candidates) {
      if ((await candidate.count()) > 0) return candidate;
    }
    throw new Error(`Could not find an element matching "${query}".`);
  }

  private async readElementText(locator: Locator): Promise<string> {
    const [innerText, ariaLabel, valueAttr, typeAttr] = await Promise.all([
      locator.innerText().catch(() => ""),
      locator.getAttribute("aria-label").catch(() => null),
      locator.getAttribute("value").catch(() => null),
      locator.getAttribute("type").catch(() => null),
    ]);
    const parts = [innerText, ariaLabel ?? ""];
    const type = (typeAttr ?? "").toLowerCase();
    if (type === "submit" || type === "button" || type === "reset" || type === "") {
      if (valueAttr) parts.push(valueAttr);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
  }

  private async readFieldMeta(locator: Locator): Promise<InputFieldMeta> {
    const [type, name, id, placeholder, autocomplete] = await Promise.all([
      locator.getAttribute("type"),
      locator.getAttribute("name"),
      locator.getAttribute("id"),
      locator.getAttribute("placeholder"),
      locator.getAttribute("autocomplete"),
    ]);
    return {
      ...(type ? { type } : {}),
      ...(name ? { name } : {}),
      ...(id ? { id } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(autocomplete ? { autocomplete } : {}),
    };
  }

  private async findCredentialField(
    page: Page,
    explicit: string | undefined,
    fallbacks: string[],
  ): Promise<Locator | null> {
    if (explicit) {
      const locator = page.locator(explicit).first();
      return (await locator.count()) > 0 ? locator : null;
    }
    for (const selector of fallbacks) {
      const group = page.locator(selector);
      const count = Math.min(await group.count(), 6);
      for (let index = 0; index < count; index += 1) {
        const item = group.nth(index);
        if (await item.isVisible().catch(() => false)) return item;
      }
    }
    return null;
  }

  private rememberStatus(session: UserSession, page: Page, httpStatus: number | undefined): void {
    if (httpStatus === undefined) return;
    session.lastHttpStatus = httpStatus;
    session.lastStatusUrl = page.url();
  }

  private statusFor(session: UserSession, page: Page): number | undefined {
    if (session.lastStatusUrl && session.lastStatusUrl === page.url()) return session.lastHttpStatus;
    return undefined;
  }

  private async settle(page: Page): Promise<void> {
    await page.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => undefined);
    await delay(250);
  }

  private timeout(): number {
    return this.config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private viewport(): { width: number; height: number } {
    return this.config.viewport ?? DEFAULT_VIEWPORT;
  }
}

function instructionFor(reason: BrowserTakeoverReason, summary: string): string {
  const lead: Record<BrowserTakeoverReason, string> = {
    captcha: "A CAPTCHA is blocking automation. Solve it in the live browser, then mark the takeover complete.",
    two_factor: "A verification code is required. Enter it in the live browser, then mark the takeover complete.",
    site_blocked: "The site blocked the automated browser. Complete the check in the live browser, then mark the takeover complete.",
    payment_or_confirmation:
      "This step takes payment or final confirmation. Review it and finish in the live browser. The assistant will not pay, book, or confirm.",
    login_required: "Sign-in is required. Complete it in the live browser, then mark the takeover complete.",
    manual: "The assistant paused so you can continue in the live browser.",
  };
  const detail = summary.trim();
  return detail ? `${lead[reason]} ${detail}` : lead[reason];
}

function sanitizeUserId(userId: string): string {
  const cleaned = userId
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : "user";
}

function assertHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid URL: ${value.slice(0, 200)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http and https URLs can be opened. Received ${url.protocol}`);
  }
  return url;
}

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function domainFrom(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    if (trimmed.includes("://")) return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
  return trimmed.toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
}

function normalizeResultLimit(maxResults: number): number {
  if (!Number.isFinite(maxResults) || maxResults <= 0) return 8;
  return Math.min(Math.floor(maxResults), 25);
}

function looksLikeSelector(value: string): boolean {
  if (/^(xpath=|css=|text=|id=|role=|nth=|internal:)/.test(value)) return true;
  if (/^[#.[]/.test(value)) return true;
  if (/^[a-z][\w-]*(\[|:nth|#|\.).+/i.test(value)) return true;
  return value.includes(">") || value.includes(">>");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalString(value: unknown, limit = 180): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, limit);
}

function parseExtract(value: unknown): RawExtract {
  const record = asRecord(value);
  if (!record) throw new Error("Could not read the page.");
  const links: Array<{ text: string; href: string }> = [];
  if (Array.isArray(record.links)) {
    for (const entry of record.links) {
      const link = asRecord(entry);
      if (!link) continue;
      const href = asString(link.href).trim();
      if (!href) continue;
      links.push({ text: optionalString(link.text) ?? "", href });
      if (links.length >= LINK_LIMIT) break;
    }
  }
  const interactiveElements: InteractiveElement[] = [];
  if (Array.isArray(record.interactiveElements)) {
    for (const entry of record.interactiveElements) {
      const element = asRecord(entry);
      if (!element) continue;
      const selector = asString(element.selector).trim();
      const tag = asString(element.tag).trim().toLowerCase();
      if (!selector || !tag) continue;
      const role = optionalString(element.role, 40);
      const type = optionalString(element.type, 40);
      const href = optionalString(element.href, 2_000);
      const placeholder = optionalString(element.placeholder);
      const name = optionalString(element.name, 80);
      interactiveElements.push({
        index: interactiveElements.length,
        tag,
        text: optionalString(element.text) ?? "",
        selector,
        ...(role ? { role } : {}),
        ...(type ? { type } : {}),
        ...(href ? { href } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(name ? { name } : {}),
      });
      if (interactiveElements.length >= INTERACTIVE_LIMIT) break;
    }
  }
  const iframeSrcs: string[] = [];
  if (Array.isArray(record.iframeSrcs)) {
    for (const entry of record.iframeSrcs) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      iframeSrcs.push(entry.trim());
      if (iframeSrcs.length >= 40) break;
    }
  }
  const inputMeta: PageDetectionInput["inputMeta"] = [];
  if (Array.isArray(record.inputMeta)) {
    for (const entry of record.inputMeta) {
      const field = asRecord(entry);
      if (!field) continue;
      const type = optionalString(field.type, 40);
      const name = optionalString(field.name, 80);
      const id = optionalString(field.id, 80);
      const placeholder = optionalString(field.placeholder);
      const autocomplete = optionalString(field.autocomplete, 80);
      inputMeta.push({
        ...(type ? { type } : {}),
        ...(name ? { name } : {}),
        ...(id ? { id } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(autocomplete ? { autocomplete } : {}),
      });
      if (inputMeta.length >= 100) break;
    }
  }
  return {
    title: asString(record.title).replace(/\s+/g, " ").trim(),
    text: asString(record.text),
    links,
    interactiveElements,
    iframeSrcs,
    inputMeta,
  };
}

function parseSearchResults(value: unknown, limit: number): WebSearchResult[] {
  if (!Array.isArray(value)) return [];
  const results: WebSearchResult[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const title = asString(record.title).replace(/\s+/g, " ").trim().slice(0, 300);
    const url = unwrapDuckDuckGoUrl(asString(record.url));
    const snippet = asString(record.snippet).replace(/\s+/g, " ").trim().slice(0, 500);
    if (!title || !url) continue;
    const key = `${title}\n${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ title, url, snippet });
    if (results.length >= limit) break;
  }
  return results;
}

function unwrapDuckDuckGoUrl(href: string): string {
  const trimmed = href.trim();
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed, "https://duckduckgo.com");
  } catch {
    return "";
  }
  const uddg = url.searchParams.get("uddg");
  if (uddg) {
    try {
      const target = new URL(uddg);
      if (target.protocol === "http:" || target.protocol === "https:") return target.href;
    } catch {
      return "";
    }
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  const host = url.hostname.toLowerCase();
  if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) return "";
  return url.href;
}

function searchResultsScript(limit: number): string {
  return String.raw`(() => {
    var limit = ${limit};
    var results = [];
    var seen = {};
    function textOf(el) {
      var raw = (el && (el.innerText || el.textContent)) || "";
      return String(raw).replace(/\s+/g, " ").trim();
    }
    function isAd(el) {
      var node = el;
      for (var depth = 0; node && depth < 6; depth++) {
        var cls = (node.getAttribute && node.getAttribute("class")) || "";
        if (/result--ad|badge--ad|\bis-ad\b|\bads\b/i.test(cls)) return true;
        node = node.parentElement;
      }
      return false;
    }
    function push(title, url, snippet) {
      var cleanTitle = textOf({ innerText: title });
      var cleanUrl = String(url || "").trim();
      var cleanSnippet = textOf({ innerText: snippet });
      if (!cleanTitle || !cleanUrl || seen[cleanTitle + "\n" + cleanUrl]) return;
      seen[cleanTitle + "\n" + cleanUrl] = true;
      results.push({
        title: cleanTitle.slice(0, 300),
        url: cleanUrl,
        snippet: cleanSnippet.slice(0, 500),
      });
    }
    function from(link, snippetEl) {
      if (!link || isAd(link)) return;
      push(textOf(link), link.getAttribute("href") || link.href || "", snippetEl ? textOf(snippetEl) : "");
    }
    var blocks = document.querySelectorAll(".result, .web-result");
    for (var i = 0; i < blocks.length && results.length < limit; i++) {
      var block = blocks[i];
      if (isAd(block)) continue;
      var link = block.querySelector("a.result__a, a.result-link");
      from(link, block.querySelector(".result__snippet"));
    }
    if (results.length === 0) {
      var links = document.querySelectorAll("a.result-link, a.result__a");
      for (var j = 0; j < links.length && results.length < limit; j++) {
        var anchor = links[j];
        if (isAd(anchor)) continue;
        var parent = (anchor.closest && anchor.closest("td, .result, .result__body")) || anchor.parentElement;
        var snippet = textOf(parent);
        var title = textOf(anchor);
        if (title && snippet.indexOf(title) === 0) snippet = snippet.slice(title.length).trim();
        push(title, anchor.getAttribute("href") || anchor.href || "", snippet);
      }
    }
    if (results.length === 0) {
      var redirects = document.querySelectorAll("a[href*='uddg=']");
      for (var k = 0; k < redirects.length && results.length < limit; k++) {
        from(redirects[k], null);
      }
    }
    return results;
  })()`;
}

const PAGE_EXTRACT_SCRIPT = String.raw`(() => {
  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function (ch) { return "\\" + ch; });
  }
  function countSelector(selector) {
    try { return document.querySelectorAll(selector).length; } catch (error) { return 0; }
  }
  function textOf(el) {
    var raw = (el && (el.innerText || el.textContent)) || "";
    return String(raw).replace(/\s+/g, " ").trim();
  }
  function uniqueAttr(el, attr) {
    var value = el.getAttribute(attr);
    if (!value) return "";
    var sel = el.tagName.toLowerCase() + "[" + attr + '="' + cssEscape(value) + '"]';
    return countSelector(sel) === 1 ? sel : "";
  }
  function pathSelector(el) {
    var parts = [];
    var node = el;
    var depth = 0;
    while (node && node.nodeType === 1 && node !== document.body && depth < 8) {
      var tag = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      var same = 0;
      var index = 0;
      var children = parent.children;
      for (var i = 0; i < children.length; i++) {
        if (children[i].tagName === node.tagName) {
          same += 1;
          if (children[i] === node) index = same;
        }
      }
      if (index === 0) index = 1;
      parts.unshift(same > 1 ? tag + ":nth-of-type(" + index + ")" : tag);
      if (parent.id) {
        parts.unshift("#" + cssEscape(parent.id));
        break;
      }
      node = parent;
      depth += 1;
    }
    return parts.join(" > ");
  }
  function uniqueSelector(el) {
    if (el.id) {
      var idSel = "#" + cssEscape(el.id);
      if (countSelector(idSel) === 1) return idSel;
    }
    var attrs = ["data-testid", "data-test", "data-cy", "name", "placeholder"];
    for (var a = 0; a < attrs.length; a++) {
      var found = uniqueAttr(el, attrs[a]);
      if (found) return found;
    }
    var aria = el.getAttribute("aria-label");
    if (aria && aria.length <= 80) {
      var ariaSel = el.tagName.toLowerCase() + '[aria-label="' + cssEscape(aria) + '"]';
      if (countSelector(ariaSel) === 1) return ariaSel;
    }
    return pathSelector(el);
  }
  function isVisible(el) {
    var type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "hidden") return false;
    if (el.hasAttribute("hidden")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.closest && el.closest("[aria-hidden='true']")) return false;
    var style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden") return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  function roleOf(el) {
    var explicit = el.getAttribute("role");
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "summary") return "button";
    if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return "";
  }
  function labelOf(el) {
    var tag = el.tagName.toLowerCase();
    var type = (el.getAttribute("type") || "").toLowerCase();
    var bits = [];
    var aria = el.getAttribute("aria-label");
    if (aria) bits.push(aria);
    if (tag === "input" && (type === "submit" || type === "button" || type === "reset")) {
      var value = el.getAttribute("value");
      if (value) bits.push(value);
    } else if (tag !== "input" && tag !== "textarea") {
      var visible = el.innerText || "";
      if (visible) bits.push(visible);
    }
    var placeholder = el.getAttribute("placeholder");
    if (placeholder) bits.push(placeholder);
    var title = el.getAttribute("title");
    if (title) bits.push(title);
    return bits.join(" ").replace(/\s+/g, " ").trim().slice(0, 180);
  }
  var bodyText = "";
  if (document.body) bodyText = textOf(document.body).slice(0, 20000);
  var links = [];
  var seenLinks = {};
  var anchors = document.querySelectorAll("a[href]");
  for (var l = 0; l < anchors.length && links.length < 40; l++) {
    var anchor = anchors[l];
    var href = "";
    if (typeof anchor.href === "string") href = anchor.href;
    if (!href || href.indexOf("javascript:") === 0 || href.indexOf("mailto:") === 0 || href.indexOf("tel:") === 0) continue;
    if (seenLinks[href]) continue;
    seenLinks[href] = true;
    links.push({ text: (textOf(anchor) || anchor.getAttribute("aria-label") || "").slice(0, 180), href: href });
  }
  var interactiveElements = [];
  var nodes = document.querySelectorAll("a[href], button, input, select, textarea, summary, [role='button'], [role='link'], [role='textbox'], [role='searchbox'], [role='checkbox'], [role='radio'], [role='combobox'], [role='menuitem'], [role='tab'], [contenteditable='true']");
  for (var n = 0; n < nodes.length && interactiveElements.length < 50; n++) {
    var el = nodes[n];
    if (!isVisible(el)) continue;
    var selector = uniqueSelector(el);
    if (!selector) continue;
    var tag = el.tagName.toLowerCase();
    var item = { index: interactiveElements.length, tag: tag, text: labelOf(el), selector: selector };
    var role = roleOf(el);
    if (role) item.role = role;
    var inputType = el.getAttribute("type");
    if (inputType) item.type = inputType;
    if (tag === "a" && typeof el.href === "string") item.href = el.href;
    var fieldPlaceholder = el.getAttribute("placeholder");
    if (fieldPlaceholder) item.placeholder = fieldPlaceholder;
    var fieldName = el.getAttribute("name");
    if (fieldName) item.name = fieldName;
    interactiveElements.push(item);
  }
  var iframeSrcs = [];
  var frames = document.querySelectorAll("iframe");
  for (var f = 0; f < frames.length && iframeSrcs.length < 40; f++) {
    var src = frames[f].getAttribute("src") || frames[f].getAttribute("data-src") || "";
    if (src) iframeSrcs.push(src);
  }
  var inputMeta = [];
  var fields = document.querySelectorAll("input, textarea, select");
  for (var p = 0; p < fields.length && inputMeta.length < 100; p++) {
    var field = fields[p];
    var meta = {};
    var metaType = field.getAttribute("type");
    var metaName = field.getAttribute("name");
    var metaId = field.getAttribute("id");
    var metaPlaceholder = field.getAttribute("placeholder");
    var metaAutocomplete = field.getAttribute("autocomplete");
    if (metaType) meta.type = metaType;
    if (metaName) meta.name = metaName;
    if (metaId) meta.id = metaId;
    if (metaPlaceholder) meta.placeholder = metaPlaceholder;
    if (metaAutocomplete) meta.autocomplete = metaAutocomplete;
    inputMeta.push(meta);
  }
  return {
    title: document.title || "",
    text: bodyText,
    links: links,
    interactiveElements: interactiveElements,
    iframeSrcs: iframeSrcs,
    inputMeta: inputMeta,
  };
})()`;
