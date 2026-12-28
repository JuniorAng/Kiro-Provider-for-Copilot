import type * as vscode from "vscode";
import { KiroAuthError, needsRefresh, refreshCredential } from "./auth/kiroAuth";
import type { KiroCredential } from "./types";

const SECRET_KEY = "kiroProvider.credential";

/** Parses the stored JSON; anything malformed counts as signed out. */
function parseCredential(raw: unknown): KiroCredential | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const c = raw as Record<string, unknown>;
  if (c.kind === "api_key") {
    return typeof c.token === "string" && typeof c.region === "string" ? (c as unknown as KiroCredential) : undefined;
  }
  if (c.kind === "oauth") {
    const ok =
      typeof c.access === "string" &&
      typeof c.refresh === "string" &&
      typeof c.expires === "number" &&
      typeof c.region === "string" &&
      typeof c.accountId === "string";
    return ok ? (c as unknown as KiroCredential) : undefined;
  }
  return undefined;
}

/** Keeps the Kiro credential in VS Code SecretStorage and refreshes it on demand. */
export class KiroAuthController {
  private refreshing: Promise<KiroCredential> | undefined;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  async current(): Promise<KiroCredential | undefined> {
    const raw = await this.secrets.get(SECRET_KEY);
    if (!raw) return undefined;
    try {
      return parseCredential(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  /** Returns a usable credential. Throws KiroAuthError when signed out. */
  async getAccess(forceRefresh = false): Promise<KiroCredential> {
    const cred = await this.current();
    if (!cred) throw new KiroAuthError("Not signed in.", { definitive: true });
    if (cred.kind === "api_key" || (!forceRefresh && !needsRefresh(cred))) return cred;
    this.refreshing ??= this.refresh(cred).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async save(cred: KiroCredential): Promise<void> {
    await this.secrets.store(SECRET_KEY, JSON.stringify(cred));
  }

  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
  }

  private async refresh(cred: KiroCredential): Promise<KiroCredential> {
    if (cred.kind !== "oauth") return cred;
    try {
      const next = await refreshCredential(cred);
      await this.save(next);
      return next;
    } catch (e) {
      if (e instanceof KiroAuthError && e.definitive) await this.clear();
      throw e;
    }
  }
}
