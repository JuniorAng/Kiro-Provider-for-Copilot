import type * as vscode from "vscode";
import { KiroAuthError, needsRefresh, refreshCredential } from "./auth/kiroAuth";
import { KIRO_BUILDER_ID_PROFILE_ARN } from "./kiro/wire";
import type { KiroCredential, KiroLoginPreferences, KiroSignInMethod } from "./types";

const SECRET_KEY = "kiroProvider.credential";
const PREFS_KEY = "kiroProvider.loginPreferences";
const SIGN_IN_METHODS: readonly KiroSignInMethod[] = ["idc", "builder", "google", "github", "apikey"];

/** Reads saved preferences leniently; malformed values are dropped field by field. */
function parsePreferences(raw: unknown): KiroLoginPreferences {
  if (typeof raw !== "object" || raw === null) return {};
  const c = raw as Record<string, unknown>;
  const prefs: KiroLoginPreferences = {};
  if (typeof c.method === "string" && SIGN_IN_METHODS.includes(c.method as KiroSignInMethod)) {
    prefs.method = c.method as KiroSignInMethod;
  }
  for (const key of ["idcStartUrl", "idcRegion", "apiKeyRegion", "lastProfileArn"] as const) {
    const value = c[key];
    if (typeof value === "string" && value.trim()) prefs[key] = value.trim();
  }
  return prefs;
}

/** Sign-in state that an existing credential implies, for users upgrading from earlier versions. */
function prefsFromCredential(cred: KiroCredential): KiroLoginPreferences {
  if (cred.kind === "api_key") return { method: "apikey", apiKeyRegion: cred.region };
  const prefs: KiroLoginPreferences = cred.kiroProfileArn ? { lastProfileArn: cred.kiroProfileArn } : {};
  if (cred.kiroClientId && cred.kiroOidcRegion) {
    if (cred.kiroProfileArn === KIRO_BUILDER_ID_PROFILE_ARN) return { ...prefs, method: "builder" };
    return { ...prefs, method: "idc", idcRegion: cred.kiroOidcRegion };
  }
  return prefs;
}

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
      const parsed = parseCredential(JSON.parse(raw));
      if (parsed?.kind === "oauth" && parsed.authorizedAt === undefined) {
        const migrated: KiroCredential = { ...parsed, authorizedAt: Date.now() };
        try {
          await this.secrets.store(SECRET_KEY, JSON.stringify(migrated));
        } catch {
          // Keep the in-memory timestamp if the store write fails.
        }
        return migrated;
      }
      return parsed;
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

  /** Removes the credential only; remembered sign-in preferences stay for the next login. */
  async clear(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
  }

  /** Saved sign-in preferences, seeded from the current credential when none were saved yet. */
  async preferences(): Promise<KiroLoginPreferences> {
    const raw = await this.secrets.get(PREFS_KEY);
    let prefs: KiroLoginPreferences = {};
    try {
      prefs = raw ? parsePreferences(JSON.parse(raw)) : {};
    } catch {
      prefs = {};
    }
    if (prefs.method) return prefs;
    const cred = await this.current();
    return cred ? { ...prefsFromCredential(cred), ...prefs } : prefs;
  }

  /** Merges non-empty string fields into the remembered preferences and persists them. */
  async savePreferences(patch: KiroLoginPreferences): Promise<KiroLoginPreferences> {
    const current = await this.preferences();
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (typeof value === "string" && value.trim()) merged[key] = value.trim();
    }
    const next = parsePreferences(merged);
    await this.secrets.store(PREFS_KEY, JSON.stringify(next));
    return next;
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
