/** Email/password sessions stored as SHA-256 token hashes. */
import type { AuthResponse, UserPublic } from "@personal-assistant/shared";
import { generateRandomToken, hashPassword, sha256Hex, verifyPassword } from "../crypto.js";
import type { AppStore } from "../db/store.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_EMAIL_LENGTH = 320;
const MAX_NAME_LENGTH = 120;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AuthErrorCode =
  | "INVALID_EMAIL"
  | "INVALID_PASSWORD"
  | "INVALID_NAME"
  | "EMAIL_TAKEN"
  | "INVALID_CREDENTIALS";

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly statusCode: number;

  constructor(code: AuthErrorCode, message: string, statusCode: number) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface SignupInput {
  email: string;
  password: string;
  name: string;
}

export interface SigninInput {
  email: string;
  password: string;
}

export class AuthService {
  private dummyHash: Promise<string> | null = null;

  constructor(private readonly store: AppStore) {}

  async signup(input: SignupInput): Promise<AuthResponse> {
    const email = normalizeEmail(input.email);
    const name = input.name.trim();
    assertEmail(email);
    assertPassword(input.password);
    if (!name || name.length > MAX_NAME_LENGTH) {
      throw new AuthError("INVALID_NAME", "Name is required.", 400);
    }
    if (this.store.getUserByEmail(email)) {
      throw new AuthError("EMAIL_TAKEN", "An account with that email already exists.", 409);
    }

    let user;
    try {
      user = this.store.createUser({
        email,
        name,
        passwordHash: await hashPassword(input.password),
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AuthError("EMAIL_TAKEN", "An account with that email already exists.", 409);
      }
      throw error;
    }

    const token = this.issueSession(user.id);
    const publicUser = this.requirePublicUser(user.id);
    return { token, user: publicUser };
  }

  async signin(input: SigninInput): Promise<AuthResponse> {
    const email = normalizeEmail(input.email);
    const user = EMAIL_PATTERN.test(email) ? this.store.getUserByEmail(email) : null;
    if (!user) {
      await this.burnPasswordTime(input.password);
      throw new AuthError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
    }

    const matches = await verifyPassword(input.password, user.passwordHash);
    if (!matches) {
      throw new AuthError("INVALID_CREDENTIALS", "Invalid email or password.", 401);
    }

    const token = this.issueSession(user.id);
    const publicUser = this.requirePublicUser(user.id);
    return { token, user: publicUser };
  }

  signout(token: string): void {
    this.store.deleteAuthSession(sha256Hex(token));
  }

  authenticate(token: string): UserPublic | null {
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    const session = this.store.getAuthSession(tokenHash);
    if (!session) return null;

    const expiresAt = Date.parse(session.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      this.store.deleteAuthSession(tokenHash);
      return null;
    }

    return this.store.getUserPublic(session.userId);
  }

  private issueSession(userId: string): string {
    const token = generateRandomToken();
    this.store.createAuthSession({
      tokenHash: sha256Hex(token),
      userId,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    });
    return token;
  }

  private requirePublicUser(userId: string): UserPublic {
    const user = this.store.getUserPublic(userId);
    if (!user) throw new Error("User disappeared after sign-in.");
    return user;
  }

  private burnPasswordTime(password: string): Promise<boolean> {
    this.dummyHash ??= hashPassword("personal-assistant-dummy-password");
    return this.dummyHash.then((stored) => verifyPassword(password, stored));
  }
}

function assertEmail(email: string): void {
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    throw new AuthError("INVALID_EMAIL", "Enter a valid email address.", 400);
  }
}

function assertPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new AuthError(
      "INVALID_PASSWORD",
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      400,
    );
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new AuthError(
      "INVALID_PASSWORD",
      `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`,
      400,
    );
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE"
  );
}
