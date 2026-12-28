/**
 * Kiro plan usage status bar: monthly plan credits, bonus/add-on grants,
 * overage, session credits/tokens and context estimate. Modeled on the
 * OpenDesign provider's usage bar.
 */
import * as vscode from "vscode";
import { DEFAULT_SESSION_EXPIRY_HOURS, KiroAuthError, sessionExpiresAt } from "./auth/kiroAuth";
import type { KiroAuthController } from "./authController";
import {
  fetchKiroUsage,
  formatCreditCount,
  formatResetDuration,
  usagePercent,
  usageSummaryText,
  type KiroUsage,
} from "./kiro/usage";
import { KiroHttpError } from "./kiro/wire";
import type { KiroCredential, TokenUsage } from "./types";

const CONFIG_SECTION = "kiroProvider";
const CACHE_TTL_MS = 5 * 60_000;

function isStatusBarEnabled(): boolean {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>("enableUsageStatusBar", true);
}

/** Poll interval in milliseconds, clamped to 1-60 minutes. */
function refreshIntervalMs(): number {
  const minutes = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>("usageRefreshInterval", 5);
  return Math.min(Math.max(minutes, 1), 60) * 60_000;
}

function isExpiryCountdownEnabled(): boolean {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>("showExpiryCountdown", true);
}

/** Session expiry hours, clamped to 1-24. */
function sessionExpiryHours(): number {
  const hours = vscode.workspace.getConfiguration(CONFIG_SECTION).get<number>("sessionExpiryHours", DEFAULT_SESSION_EXPIRY_HOURS);
  return Math.min(Math.max(hours, 1), 24);
}

/** Compact token count, e.g. "1.2K", "3.4M". */
export function formatTokenCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

export class KiroStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly configListener: vscode.Disposable;
  private timer: NodeJS.Timeout | undefined;
  private countdownTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<KiroUsage | undefined> | undefined;
  private activeCredential: KiroCredential | undefined;
  private snapshot: KiroUsage | undefined;
  private lastFetchAt = 0;
  private error: string | undefined;
  private sessionCredits = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private contextTokens = 0;

  constructor(
    private readonly controller: KiroAuthController,
    private readonly log: (message: string) => void,
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    this.item.name = "Kiro Usage";
    this.item.command = "kiroProvider.checkUsage";
    this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(CONFIG_SECTION)) return;
      if (e.affectsConfiguration(`${CONFIG_SECTION}.enableUsageStatusBar`)) {
        this.applySetting();
      } else if (e.affectsConfiguration(`${CONFIG_SECTION}.usageRefreshInterval`)) {
        this.startPolling();
      } else if (
        e.affectsConfiguration(`${CONFIG_SECTION}.showExpiryCountdown`) ||
        e.affectsConfiguration(`${CONFIG_SECTION}.sessionExpiryHours`)
      ) {
        this.render();
      }
    });
    this.applySetting();
  }

  dispose(): void {
    this.stopPolling();
    this.stopClock();
    this.configListener.dispose();
    this.item.dispose();
  }

  private applySetting(): void {
    if (isStatusBarEnabled()) {
      this.item.show();
      this.startPolling();
      this.startClock();
      this.render();
    } else {
      this.stopPolling();
      this.stopClock();
      this.item.hide();
    }
  }

  private stopPolling(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private stopClock(): void {
    if (!this.countdownTimer) return;
    clearInterval(this.countdownTimer);
    this.countdownTimer = undefined;
  }

  private startClock(): void {
    this.stopClock();
    this.countdownTimer = setInterval(() => this.render(), 60_000);
  }

  private startPolling(): void {
    this.stopPolling();
    void this.refresh().catch((e: unknown) => this.log(`usage refresh failed: ${e instanceof Error ? e.message : String(e)}`));
    this.timer = setInterval(() => {
      void this.refresh().catch((e: unknown) => this.log(`usage refresh failed: ${e instanceof Error ? e.message : String(e)}`));
    }, refreshIntervalMs());
  }

  /** Estimated tokens of the request context, shown when no plan usage is known yet. */
  setContextTokens(count: number): void {
    this.contextTokens = count;
    this.render();
  }

  /** Adds one response's reported token usage and credits to the session totals. */
  recordUsage(tokenUsage?: TokenUsage, credits?: number): void {
    if (tokenUsage) {
      this.inputTokens += tokenUsage.uncachedInputTokens + tokenUsage.cacheReadInputTokens + tokenUsage.cacheWriteInputTokens;
      this.outputTokens += tokenUsage.outputTokens;
      this.cacheReadTokens += tokenUsage.cacheReadInputTokens;
    }
    if (credits !== undefined) this.sessionCredits += credits;
    this.render();
  }

  /** Clears the plan reading and session totals (sign-out). */
  clear(): void {
    this.snapshot = undefined;
    this.lastFetchAt = 0;
    this.error = undefined;
    this.sessionCredits = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheReadTokens = 0;
    this.contextTokens = 0;
    this.activeCredential = undefined;
    this.render();
  }

  /** Fetches plan usage (cached for 5 minutes unless forced) and re-renders. Never throws for API errors. */
  async refresh(force = false): Promise<KiroUsage | undefined> {
    if (!force && this.snapshot && Date.now() - this.lastFetchAt < CACHE_TTL_MS) {
      this.render();
      return this.snapshot;
    }
    if (this.inFlight) return this.inFlight;
    const task = this.load();
    this.inFlight = task;
    try {
      return await task;
    } finally {
      if (this.inFlight === task) this.inFlight = undefined;
    }
  }

  private async load(): Promise<KiroUsage | undefined> {
    let credential = await this.controller.current();
    this.activeCredential = credential;
    if (!credential) {
      this.snapshot = undefined;
      this.error = undefined;
      this.render();
      return undefined;
    }
    try {
      let usable = await this.controller.getAccess();
      this.activeCredential = usable;
      let usage: KiroUsage | null;
      try {
        usage = await fetchKiroUsage({ credential: usable });
      } catch (e) {
        if (!(e instanceof KiroHttpError) || (e.status !== 401 && e.status !== 403) || usable.kind !== "oauth") throw e;
        usable = await this.controller.getAccess(true);
        usage = await fetchKiroUsage({ credential: usable });
      }
      if (usage) {
        this.snapshot = usage;
        this.lastFetchAt = Date.now();
        this.error = undefined;
      } else {
        this.error = "Kiro returned no readable credit breakdown.";
      }
    } catch (e) {
      credential = await this.controller.current();
      this.activeCredential = credential;
      if (!credential) {
        this.snapshot = undefined;
        this.error = undefined;
      } else if (e instanceof KiroHttpError && credential.kind === "api_key" && (e.status === 401 || e.status === 403)) {
        // API keys use a different usage route; no report is normal.
        this.snapshot = undefined;
        this.error = undefined;
      } else {
        this.error = e instanceof KiroAuthError && e.definitive ? e.message : `Kiro usage: ${e instanceof Error ? e.message : String(e)}`;
        this.log(`usage fetch failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.render();
    return this.snapshot;
  }

  /** Command: fetch usage now and show the summary or the error. */
  async checkUsage(): Promise<void> {
    const usage = await this.refresh(true);
    if (usage) {
      void vscode.window.showInformationMessage(usageSummaryText(usage));
    } else if (this.error) {
      void vscode.window.showWarningMessage(this.error);
    } else {
      void vscode.window.showInformationMessage("Kiro: sign in to check plan usage.");
    }
  }

  private sessionExpiry(): number | undefined {
    if (!isExpiryCountdownEnabled() || !this.activeCredential) return undefined;
    return sessionExpiresAt(this.activeCredential, sessionExpiryHours());
  }

  private render(): void {
    const usage = this.snapshot;
    const expiresAt = this.sessionExpiry();
    const now = Date.now();
    const countdown =
      expiresAt === undefined
        ? undefined
        : expiresAt <= now
          ? "$(warning) expired"
          : `$(clock) ${Math.ceil((expiresAt - now) / 60_000)}m`;
    const suffix = countdown ? ` · ${countdown}` : "";
    if (usage) {
      const charges = usage.overage?.charges;
      this.item.text = `$(symbol-numeric) KR ${usagePercent(usage)}%${charges !== undefined && charges > 0 ? ` · $${charges.toFixed(2)}` : ""}${suffix}`;
    } else if (this.contextTokens > 0) {
      this.item.text = `$(symbol-numeric) KR ~${formatTokenCount(this.contextTokens)}${suffix}`;
    } else {
      this.item.text = `$(symbol-numeric) KR --${suffix}`;
    }

    const lines: string[] = [];
    if (this.sessionCredits > 0) {
      lines.push(`Credits this session: ${this.sessionCredits.toFixed(this.sessionCredits < 10 ? 3 : 2)}`);
    }
    if (this.inputTokens > 0 || this.outputTokens > 0) {
      const cache = this.cacheReadTokens > 0 ? ` (${formatTokenCount(this.cacheReadTokens)} cached)` : "";
      lines.push(`↑ ${formatTokenCount(this.inputTokens)}${cache} · ↓ ${formatTokenCount(this.outputTokens)}`);
    }
    if (this.contextTokens > 0) lines.push(`Context: ~${formatTokenCount(this.contextTokens)} tokens`);
    if (expiresAt !== undefined) {
      lines.push(
        expiresAt <= now
          ? "Sign-in session expired; run 'Kiro: Sign In' again."
          : `Session expires in ${formatResetDuration(expiresAt)} (${Math.ceil((expiresAt - now) / 60_000)} minutes)`,
      );
    }

    if (usage) {
      lines.push("", `**${usage.planName}**`);
      lines.push(`${usagePercent(usage)}% used · ${formatCreditCount(usage.totalUsed)} credits`);
      if (usage.resetsAt !== undefined) lines.push(`Resets in ${formatResetDuration(usage.resetsAt)}`);
      for (const grant of usage.bonuses) {
        const expires = grant.expiresAt !== undefined ? ` · expires in ${formatResetDuration(grant.expiresAt)}` : "";
        lines.push(`${grant.label}: ${formatCreditCount(grant.used)} / ${formatCreditCount(grant.limit)} credits${expires}`);
      }
      for (const grant of usage.addOns) {
        const expires = grant.expiresAt !== undefined ? ` · expires in ${formatResetDuration(grant.expiresAt)}` : "";
        lines.push(`${grant.label}: ${formatCreditCount(grant.used)} / ${formatCreditCount(grant.limit)} credits${expires}`);
      }
      if (usage.overage) {
        lines.push(`Overage: ${formatCreditCount(usage.overage.used)} credits`);
        const charges = usage.overage.charges !== undefined ? `$${usage.overage.charges.toFixed(2)}` : "none";
        lines.push(`Charges: ${charges}`);
      }
    }
    if (this.error) lines.push("", this.error);
    this.item.tooltip = new vscode.MarkdownString(lines.join("\n"));
  }
}
