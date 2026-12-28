import * as vscode from "vscode";
import {
  loginApiKey,
  loginBuilder,
  loginIdc,
  loginSocial,
  type KiroProfile,
} from "./auth/kiroAuth";
import { KiroAuthController } from "./authController";
import { KiroChatProvider } from "./provider";
import { KiroStatusBar } from "./statusBar";
import { KIRO_API_KEY_PREFIX, isKiroRegion, kiroProfileRegion } from "./kiro/wire";
import type { KiroCredential } from "./types";

type SignInMethod = "idc" | "builder" | "google" | "github" | "apikey";

const SIGN_IN_METHODS: ReadonlyArray<vscode.QuickPickItem & { id: SignInMethod }> = [
  { id: "idc", label: "AWS IAM Identity Center (SSO)" },
  { id: "builder", label: "AWS Builder ID" },
  { id: "google", label: "Google" },
  { id: "github", label: "GitHub" },
  { id: "apikey", label: "Kiro API key (ksk_...)" },
];

/** Bridges a VS Code cancellation token to the AbortSignal the Kiro login functions take. */
function abortOn(token: vscode.CancellationToken): AbortSignal {
  const ac = new AbortController();
  if (token.isCancellationRequested) ac.abort();
  else token.onCancellationRequested(() => ac.abort());
  return ac.signal;
}

/** Profile picker for IAM Identity Center accounts with several profiles. Returns the chosen ARN. */
async function pickProfile(profiles: readonly KiroProfile[]): Promise<string | undefined> {
  const picked = await vscode.window.showQuickPick(
    profiles.map((profile) => ({
      label: profile.name || profile.arn.split("/").pop() || profile.arn,
      description: profile.arn,
      detail: kiroProfileRegion(profile.arn),
      arn: profile.arn,
    })),
    { placeHolder: "Choose a Kiro profile", ignoreFocusOut: true },
  );
  return picked?.arn;
}

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel("Kiro");
  const log = (message: string) => out.appendLine(`[${new Date().toISOString()}] ${message}`);

  const controller = new KiroAuthController(context.secrets);
  const statusBar = new KiroStatusBar(controller, log);
  const provider = new KiroChatProvider(controller, log, statusBar);

  async function signIn(): Promise<void> {
    const method = await vscode.window.showQuickPick(SIGN_IN_METHODS, {
      placeHolder: "Sign in to Kiro",
      ignoreFocusOut: true,
    });
    if (!method) return;

    let startUrl = "";
    let region = "";
    if (method.id === "idc") {
      const url = await vscode.window.showInputBox({
        prompt: "IAM Identity Center start URL",
        placeHolder: "https://example.awsapps.com/start",
        ignoreFocusOut: true,
        validateInput: (v) => (/^https:\/\/\S+$/.test(v.trim()) ? undefined : "Enter an https URL."),
      });
      if (!url) return;
      startUrl = url.trim();
      const r = await vscode.window.showInputBox({
        prompt: "IAM Identity Center region",
        placeHolder: "us-east-1",
        ignoreFocusOut: true,
        validateInput: (v) => (isKiroRegion(v.trim()) ? undefined : "Enter an AWS region such as us-east-1."),
      });
      if (!r) return;
      region = r.trim();
    }

    let apiToken = "";
    if (method.id === "apikey") {
      const token = await vscode.window.showInputBox({
        prompt: "Kiro API key",
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim().startsWith(KIRO_API_KEY_PREFIX) ? undefined : "API keys start with ksk_."),
      });
      if (!token) return;
      apiToken = token.trim();
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Kiro sign-in", cancellable: true },
      async (progress, token) => {
        const signal = abortOn(token);
        const onCode = (url: string, instructions: string) => {
          void vscode.env.openExternal(vscode.Uri.parse(url));
          progress.report({ message: instructions });
          log("sign-in page opened");
        };
        const onProgress = (message: string) => progress.report({ message });
        try {
          let cred: KiroCredential;
          switch (method.id) {
            case "idc":
              cred = await loginIdc({ startUrl, region, onCode, onProgress, signal, pickProfile });
              break;
            case "builder":
              cred = await loginBuilder({ onCode, onProgress, signal });
              break;
            case "google":
              cred = await loginSocial({ provider: "Google", onCode, onProgress, signal });
              break;
            case "github":
              cred = await loginSocial({ provider: "Github", onCode, onProgress, signal });
              break;
            default:
              try {
                cred = await loginApiKey({ token: apiToken, signal });
              } catch (e) {
                if (!(e instanceof Error) || !/resolve to one region/i.test(e.message)) throw e;
                const r = await vscode.window.showInputBox({
                  prompt: "Enter the Kiro API key's AWS region",
                  placeHolder: "us-east-1",
                  ignoreFocusOut: true,
                  validateInput: (v) => (isKiroRegion(v.trim()) ? undefined : "Enter an AWS region such as us-east-1."),
                });
                if (!r) throw e;
                cred = await loginApiKey({ token: apiToken, region: r.trim(), signal });
              }
          }
          await controller.save(cred);
          provider.refreshModels();
          void statusBar.refresh(true).catch((e: unknown) => log(`usage refresh failed: ${e instanceof Error ? e.message : String(e)}`));
          log(`signed in (${method.id})`);
          const org = cred.kind === "oauth" && cred.orgName ? ` (${cred.orgName})` : "";
          void vscode.window.showInformationMessage(`Signed in to Kiro${org}.`);
        } catch (e) {
          if (token.isCancellationRequested) {
            void vscode.window.showInformationMessage("Kiro sign-in cancelled.");
            return;
          }
          log(`sign-in failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
          const message = e instanceof Error ? e.message : String(e);
          void vscode.window.showErrorMessage(message);
        }
      },
    );
  }

  async function signOut(): Promise<void> {
    await controller.clear();
    statusBar.clear();
    provider.refreshModels();
    log("signed out");
    void vscode.window.showInformationMessage("Signed out of Kiro.");
  }

  context.subscriptions.push(
    out,
    statusBar,
    provider,
    vscode.lm.registerLanguageModelChatProvider("kiro-omp", provider),
    vscode.commands.registerCommand("kiroProvider.signIn", signIn),
    vscode.commands.registerCommand("kiroProvider.signOut", signOut),
    vscode.commands.registerCommand("kiroProvider.refreshModels", () => provider.refreshModels()),
    vscode.commands.registerCommand("kiroProvider.checkUsage", () => statusBar.checkUsage()),
    vscode.commands.registerCommand("kiroProvider.showLog", () => out.show(true)),
  );
}

export function deactivate(): void {}
