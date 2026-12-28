<img src="images/icon.png" alt="Kiro for Copilot" width="96">

# Kiro for Copilot

Use your Kiro subscription models in VS Code Chat (GitHub Copilot Chat), with the same authentication flows and wire protocol that [omp](https://omp.sh) uses — **no `kiro-cli` required**.

Unofficial community project. Not affiliated with, endorsed by, or sponsored by AWS or Kiro.

## Why this instead of kiro-relay

- kiro-relay reads credentials from `kiro-cli`'s SQLite database and shells out to `kiro-cli` to renew tokens. Missing/broken `kiro-cli` means no models.
- This extension talks to Kiro directly, using the protocol from omp's open-source Kiro provider:
  - AWS IAM Identity Center / Builder ID device-code login (`oidc.<region>.amazonaws.com`)
  - Google / GitHub device login (`prod.us-east-1.auth.desktop.kiro.dev`)
  - `ksk_…` API keys
  - OIDC/social refresh tokens stored in VS Code SecretStorage
  - `ListAvailableModels` for the credential-scoped model roster
  - `GenerateAssistantResponse` with AWS event-stream decoding, tool calls, thinking, images, and token usage

Login tokens are stored only in VS Code SecretStorage and are kept separate from omp's `agent.db`. Both tools can refresh independently without signing each other out.

## Install

```bash
npm install
npm run build
code --install-extension kiro-provider-for-copilot-0.1.5.vsix
```

Or press F5 in VS Code to run the Extension Development Host.

Requires VS Code 1.115+. Tested on 1.151.1 and compatible with 1.138.0. The thinking-effort picker and reasoning display are guarded and simply omitted on older builds where those APIs are absent; text and tool calls keep working.

## Usage

1. `Ctrl+Shift+P` → **Kiro: Sign In**. The last sign-in method, IAM Identity Center start URL/region, and last-used profile are remembered and prefilled, including after sign-out or token expiry.
2. Pick a login method:
   - **AWS IAM Identity Center (SSO)**: Start URL (e.g. `https://d-xxxxxxxxxx.awsapps.com/start`) and region (e.g. `ap-southeast-1`). Your browser opens to approve the device code.
   - **AWS Builder ID**
   - **Google** or **GitHub**
   - **Kiro API key**: paste a `ksk_…` key; the region is probed automatically.
3. Open Chat, open the model picker, and choose a model from **Kiro**. If the group is hidden, open **Manage Models…** and enable it.
4. For models that advertise thinking effort, pick **Thinking Effort** in the model's configuration.

The status bar shows Kiro usage (e.g. `KR 446% · $138.37 · $(clock) 480m` when overage is active; percentages can exceed 100%). The clock is the remaining minutes of the AWS IAM Identity Center / Builder ID sign-in session (default 8 hours); when it reaches zero the session expired and needs `Kiro: Sign In`. Hover for total credits used, session expiry, reset countdown, bonus/add-on grants, overage credits and charges, this session's credits and tokens, and the estimated context size. It refreshes every 5 minutes by default.

Commands:

| Command | Effect |
|---|---|
| `Kiro: Sign In` | Login flow above (also used as the provider's Manage command) |
| `Kiro: Sign Out` | Delete the stored credential and hide models |
| `Kiro: Refresh Models` | Re-fetch `ListAvailableModels` for the current account |
| `Kiro: Check Usage` | Force-refresh plan usage and show a summary |
| `Kiro: Show Log` | Open the output channel (never logs tokens or conversation content) |

Settings:

| Setting | Default | Effect |
|---|---|---|
| `kiroProvider.enableUsageStatusBar` | `true` | Show the Kiro usage item in the status bar |
| `kiroProvider.usageRefreshInterval` | `5` | Minutes between usage refreshes (1-60) |
| `kiroProvider.showExpiryCountdown` | `true` | Show sign-in session remaining time in the status bar; turn off if the account does not expire |
| `kiroProvider.sessionExpiryHours` | `8` | Sign-in session lifetime in hours (1-24); match your IAM Identity Center session duration |

## How it works

| Piece | Source |
|---|---|
| Login / refresh | `src/auth/kiroAuth.ts` — OIDC client registration + device grant, Kiro social device flow, refresh token rotation, API key region probe |
| Credential store | `src/authController.ts` — VS Code SecretStorage, single-flight refresh, clear on definitive failure |
| Model roster | `src/kiro/models.ts` — AWS JSON `ListAvailableModels`, per-credential, cached 5 min |
| Plan usage | `src/kiro/usage.ts`, `src/statusBar.ts` — `GetUsageLimits` plan credits, grants, overage, session totals, status bar |
| Effort | `src/kiro/effort.ts` — reads `additionalModelRequestFieldsSchema` (adaptive `thinking`/`output_config` or `reasoning.effort`) |
| Request | `src/kiro/transform.ts` — VS Code chat messages/tools/images → Kiro `conversationState` |
| Streaming | `src/kiro/stream.ts` — `GenerateAssistantResponse` + AWS event stream decoding, pre-output retries, usage/credits |
| VS Code API | `src/provider.ts`, `src/extension.ts` — `LanguageModelChatProvider`, streaming text/thinking/tool calls, native `usage` token indicator when the backend reports token usage |

## Development

```bash
npm run compile
npm test
npm run build
```

Tests are offline unit tests for auth, model mapping/effort, request transformation, event-stream decoding, and streaming (mock fetch).

## Privacy

The extension only talks to Kiro endpoints (`oidc.<region>.amazonaws.com`, `management.<region>.kiro.dev`, `runtime.<region>.kiro.dev`, `prod.us-east-1.auth.desktop.kiro.dev`) and opens the browser for device approval. No telemetry; tokens are never logged, exported, or embedded in error messages.

## License

MIT. Adapted from omp's MIT-licensed Kiro provider (`@oh-my-pi/pi-ai`, `@oh-my-pi/pi-catalog`) and kiro-relay's MIT-licensed event-stream decoder.
