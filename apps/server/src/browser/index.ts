export { BookingStopError } from "./types.js";
export type {
  BlockDetectionResult,
  BrowserManagerConfig,
  BrowserPageSnapshot,
  CredentialVaultProvider,
  InteractiveElement,
  PaymentGuardResult,
  TakeoverNotifier,
  TakeoverStore,
  WebSearchResponse,
  WebSearchResult,
} from "./types.js";

export {
  detectPageState,
  evaluatePaymentGuard,
  extractPrices,
  extractTimes,
  isPaymentOrFinalSubmitAction,
  isSensitivePaymentField,
} from "./detector.js";
export type { InputFieldMeta, PageDetectionInput } from "./detector.js";

export { BrowserManager } from "./manager.js";
