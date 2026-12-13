/** Per-user markdown preferences stored under the data directory. */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PreferencesDocument } from "@personal-assistant/shared";

export const DEFAULT_PREFERENCES_TEMPLATE = `# Preferences

- **Home city:** (not set)
- **Party size:** (not set)
- **Dietary limits:** (not set)
- **Usual airlines:** (not set)
- **Notes:**
`;

const PREFERENCE_LINE = /^- \*\*(.+?):\*\*\s*(.*)$/;

export class PreferencesStore {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly dataDir: string) {}

  read(userId: string): Promise<PreferencesDocument> {
    const filePath = preferencesPath(this.dataDir, userId);
    return this.enqueue(userId, () => this.readFile(filePath));
  }

  write(userId: string, content: string): Promise<PreferencesDocument> {
    const filePath = preferencesPath(this.dataDir, userId);
    return this.enqueue(userId, () => this.writeFile(filePath, content));
  }

  /**
   * Updates a `- **Key:** value` line, matching the key case-insensitively.
   * Appends a new bullet when the key is not already present.
   */
  upsertKey(userId: string, key: string, value: string): Promise<PreferencesDocument> {
    const filePath = preferencesPath(this.dataDir, userId);
    return this.enqueue(userId, async () => {
      const current = await this.readFile(filePath);
      return this.writeFile(filePath, upsertPreferenceLine(current.content, key, value));
    });
  }

  private enqueue<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(userId) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.chains.set(
      userId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async readFile(filePath: string): Promise<PreferencesDocument> {
    await mkdir(path.dirname(filePath), { recursive: true });
    try {
      await writeFile(filePath, DEFAULT_PREFERENCES_TEMPLATE, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
    const content = await readFile(filePath, "utf8");
    return documentFrom(filePath, content);
  }

  private async writeFile(filePath: string, content: string): Promise<PreferencesDocument> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content, { encoding: "utf8" });
    return documentFrom(filePath, content);
  }
}

function preferencesPath(dataDir: string, userId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(userId) || userId.length > 200) {
    throw new Error("Invalid user id.");
  }
  const root = path.resolve(dataDir, "memory");
  const filePath = path.resolve(root, userId, "preferences.md");
  const relative = path.relative(root, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Invalid user id.");
  }
  return filePath;
}

function upsertPreferenceLine(content: string, key: string, value: string): string {
  const normalizedKey = key.trim();
  if (!normalizedKey || /[\r\n*]/.test(normalizedKey) || /[\r\n]/.test(value)) {
    throw new Error("Preference key and value must be single-line, and the key must not contain '*'.");
  }

  const lines = content.split(/\r?\n/);
  let found = false;
  const nextLines = lines.map((line) => {
    const match = PREFERENCE_LINE.exec(line);
    const label = match?.[1];
    if (!match || label === undefined) return line;
    if (label.trim().toLowerCase() !== normalizedKey.toLowerCase()) return line;
    found = true;
    return formatPreferenceLine(label.trim(), value);
  });

  if (found) return nextLines.join("\n");

  const bullet = formatPreferenceLine(normalizedKey, value);
  const base = content.replace(/\s*$/, "");
  return base ? `${base}\n${bullet}\n` : `${bullet}\n`;
}

function formatPreferenceLine(label: string, value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 0 ? `- **${label}:** ${trimmed}` : `- **${label}:**`;
}

async function documentFrom(filePath: string, content: string): Promise<PreferencesDocument> {
  const info = await stat(filePath);
  return { content, updatedAt: info.mtime.toISOString() };
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}
