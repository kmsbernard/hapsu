# Design: Local Deploy Token Management & Instance Auto-Discovery

> **Architecture design record (implemented):** For current `hapsu auth` usage, see [Getting Started](../guides/getting-started.md#cloudflare-api-tokens).

- **Status:** Implemented (v2, 2026-12-05) — revised after Claude (`claude-fable-5-2`) architectural & security review (all 7 blocking items B1–B7 resolved; v1 scope tightened), human-approved on 2026-12-05 (task `D12`).
- **North Star:** Maintain Hapsu's least-privilege security posture while eliminating the two biggest recurring local-CLI friction points: re-exporting `CLOUDFLARE_API_TOKEN` before every command, and memorizing random instance names (`hapsu-<label>-<6chars>`).
- **Model:** GitHub CLI (`gh`) model — **OS Keychain first** (prompted on save, via `@napi-rs/keyring`), **explicit `--insecure-storage`** plaintext fallback on POSIX (`hapsu auth login --insecure-storage` only, never silent), **non-secret metadata separated** into `config.json`, and **live Cloudflare API discovery** as the sole source of truth for instances.

---

## 1. Problem Statement & Confirmed Decisions

Today, `packages/cli` stores nothing locally:
- `hapsu init` guides the user through creating a Cloudflare Deploy token (shown once by Cloudflare), validates it, deploys the instance, and discards the token on exit (`packages/cli/src/cf/init.ts`, `packages/cli/src/cf/tokens-guide.ts`).
- Every follow-up operational command (`hapsu status`, `hapsu upgrade`, `hapsu webhook add`, `hapsu teardown`) immediately fails with `UsageError` unless `CLOUDFLARE_API_TOKEN` is exported in the shell AND `--name <instance>` is passed explicitly (`packages/cli/src/commands/cf.ts:486-489`).
- Only `hapsu import posthog` currently performs live instance auto-discovery (`discoverHapsuInstances` in `packages/cli/src/commands/import.ts:431-439`) and interactive token recovery.

Unlike SaaS CLIs (`gh`, `vercel`, `supabase`, `wrangler`) with first-party OAuth re-login, Hapsu is a **BYOC (Bring Your Own Cloudflare)** tool using user-created Custom API Tokens shown only once. Losing the deploy token forces a manual dashboard trip.

**Confirmed Decisions:**
1. **Use a proven keyring library (`@napi-rs/keyring`, exact-pinned to `2.1.2`)** via `optionalDependencies` + lazy loading rather than hand-rolled OS shell wrappers, minimizing cross-platform maintenance while keeping `npx @hapsu/cli` installable on unsupported platforms.
2. **Store ONLY the full Deploy token locally (prompted; default Yes for OS keychain, never silent for plaintext).** Only tokens passing full `checkDeployTokenDetailed` may be saved under `cf-deploy:<accountId>`. Never persist `HAPSU_DATA_TOKEN`, `HAPSU_SQL_TOKEN`, `BASIN_SQL_TOKEN`, narrow import-only tokens, `writeKey`/`mcpToken`, `POSTHOG_API_KEY`, or webhook signing secrets locally.
3. **Never silently fall back to plaintext.** Plaintext storage is POSIX-only, exposed through one explicit entry point (`hapsu auth login --insecure-storage`) with an honest warning, stored in `$XDG_STATE_HOME/hapsu/credentials.json` (`0600`), and refused inside a git work tree. Not supported on Windows (where Credential Manager is always available and `0600` has no effect).
4. **Separate non-secret metadata (`config.json`) from secrets**, and keep **Cloudflare API live discovery as the sole source of truth** for target selection. `config.json` is never used to select a mutation target without live verification.
5. **Preserve CI / agent safety and determinism.** Environment variables always take strict precedence; irreversible operations (`teardown`, `queue-delete-user` add) never execute non-interactively from stored credentials; `HAPSU_NO_STORED_AUTH=1` completely disables local auth reads/writes for agents and test harnesses.
6. **Explicit non-goal:** There is **no** `hapsu auth token` command or any flag that prints a stored token.

---

## 2. Threat Model, Security Boundary & Storage Layout

### 2.1 Honest Threat Model

Be explicit about what OS keychains protect against — and what they do **not**:

- **What OS Keychain buys:**
  - Encryption at rest managed by the OS.
  - Exclusion from dotfiles repos, cloud backup/sync tools, and accidental `cat`/`grep`/git commits.
  - No plaintext file sitting on disk for scripts or AI coding agents to stumble upon while reading files.
- **What OS Keychain does NOT stop (same-user threat model):**
  - **macOS:** Keychain item ACLs trust the binary that created the item — which is the `node` binary. Any Node script executed with the same `node` binary (e.g., an npm `postinstall` script) can read the `"hapsu"` entry without prompting.
  - **Linux Secret Service:** Any process in the unlocked desktop session can read the unlocked collection.
  - **Windows Credential Manager:** Any process running as the current OS user can read its entries.
- **How Hapsu mitigates same-user / local coding-agent risk:**
  1. **Irreversible operations gate (B4):** `hapsu teardown` (without `--dry-run`) and `hapsu queue-delete-user` add **cannot run non-interactively using stored credentials**. They require either an interactive TTY with typed confirmation OR an explicit `CLOUDFLARE_API_TOKEN` in the environment.
  2. **No token export command:** There is no `hapsu auth token` command to dump stored secrets.
  3. **Agent & harness isolation:** `AGENTS.md`, `e2e/`, and `packages/cli/live/` set `HAPSU_NO_STORED_AUTH=1` so automated runs never accidentally touch a developer's personal stored account.

### 2.2 What Is Stored Where

| Artifact | Stored Locally? | Location | Notes |
|---|---|---|---|
| **Full Deploy token** (`CLOUDFLARE_API_TOKEN`) | **Prompted** (default Yes for keychain; flag-only `--insecure-storage` for plaintext) | OS Keychain (`service: "hapsu"`, `account: "cf-deploy:<accountId>"`)<br>or `$XDG_STATE_HOME/hapsu/credentials.json` (`0600`, POSIX `--insecure-storage` only) | Never stored in a Worker (default mode). Zero-downtime rotatable if lost/revoked. Only tokens passing `checkDeployTokenDetailed` may be saved. |
| **Non-secret CLI metadata** (`defaultAccountId`, account display names, `tokenScope`, backend hint, `defaultInstance` hint, `singleToken` flag) | **Yes** (interactive local runs; skipped in `CI` / `--dry-run` / `HAPSU_NO_STORED_AUTH=1`) | `$XDG_CONFIG_HOME/hapsu/config.json` (`0600`) | Contains **no secrets**, though it contains Cloudflare account IDs/names — do not share publicly. |
| Narrow import-only token (`Workers Scripts Edit` only) | **Never** | Memory only | Prevents overwriting or poisoning `cf-deploy:<accountId>` (B2). |
| `HAPSU_DATA_TOKEN` / `HAPSU_SQL_TOKEN` / `BASIN_SQL_TOKEN` | **Never** | Cloudflare sinks/Workers or env | No post-init deploy command needs `HAPSU_DATA_TOKEN`; `hapsu tool` stays env-only. |
| `writeKey` / `mcpToken` / `POSTHOG_API_KEY` / webhook secrets | **Never** | Printed once or stored as Worker secrets | Not CLI operator credentials. |

### 2.3 Directory Resolution (XDG-Aligned, Config vs State Separation)

Putting plaintext `credentials.json` inside `~/.config` risks accidental sync in dotfile repositories. Separate config metadata from state/credentials:

- **Config directory (`config.json`):**
  1. `HAPSU_CONFIG_DIR` (if set and non-empty — overrides both config and state dir for isolated tests).
  2. Windows: `%APPDATA%\hapsu` (fallback `path.join(os.homedir(), "AppData", "Roaming", "hapsu")`).
  3. macOS / Linux: `$XDG_CONFIG_HOME/hapsu` (if absolute) else `~/.config/hapsu`.
- **State directory (`credentials.json`, POSIX `--insecure-storage` only):**
  1. `HAPSU_CONFIG_DIR` (if set — keeps test sandboxes single-directory).
  2. `$XDG_STATE_HOME/hapsu` (if absolute) else `~/.local/state/hapsu`.

**Directory & Atomic File Safety:**
- Create parent directories with `mode: 0o700`. If an existing state directory has looser permissions (`mode & 0o077 !== 0`), refuse `--insecure-storage` (or warn on read) with an actionable `chmod 700` message.
- Write temp file with `openSync(tmpPath, "wx", 0o600)` (no symlink-following, no pre-chmod window), write payload, `fsyncSync` / `closeSync`, then `renameSync` over target. (Note: atomic rename prevents truncation/partial writes, though concurrent read-modify-write lost updates are acceptable for low-frequency local CLI config.)

### 2.4 Non-Secret `config.json` Schema (v1 — Lean)

```json
{
  "version": 1,
  "defaultAccountId": "a1b2c3d4e5f678901234567890abcdef",
  "accounts": {
    "a1b2c3d4e5f678901234567890abcdef": {
      "name": "Acme Corp",
      "tokenScope": "account",
      "credentialBackend": "keychain",
      "defaultInstance": "hapsu-prod-k3x9qa",
      "singleTokenInstances": ["hapsu-eval-x9y8z7"],
      "updatedAt": "2026-12-05T12:00:00.000Z"
    }
  }
}
```

**Forward Compatibility & Corrupt File Handling (B7):**
- **Newer version (`parsed.version > 1`):** Treat `config.json` as **read-only** for the entire run, emit a single stderr warning (`config.json uses schema v2; upgrade hapsu — skipping local config writes`), and **never overwrite it**.
- **Corrupt / unparseable JSON:** Rename to `config.json.corrupt-<unixMs>` before writing a fresh v1 file, and emit a stderr warning with the backup path.
- **No stale URL cache in v1:** `instances` URL/domain caching is omitted in v1 — `status` and pickers query live Cloudflare API state. Only `defaultInstance` (picker pre-selection hint for non-destructive commands) and `singleTokenInstances` (for accurate rotation warnings) are recorded.
- **Account ID display hygiene:** Never print full account IDs to stdout or `--json` (truncated display like `a1b2c3...cdef` on stderr/status only; full ID registered in the shared `Redactor`).

### 2.5 Plaintext Fallback `credentials.json` Schema (v1 — POSIX `--insecure-storage` Only)

```json
{
  "version": 1,
  "tokens": {
    "a1b2c3d4e5f678901234567890abcdef": {
      "deploy": "<CLOUDFLARE_API_TOKEN>",
      "updatedAt": "2026-12-05T12:00:00.000Z"
    }
  }
}
```

**Hard Guardrails on `credentials.json`:**
1. **Single explicit entry point:** Only created by `hapsu auth login --insecure-storage`. Never created silently, never offered as an interactive prompt inside `hapsu init`.
2. **POSIX only:** On Windows (`process.platform === "win32"`), `--insecure-storage` is rejected with a `UsageError` explaining that Windows Credential Manager is built-in and POSIX file permissions do not apply.
3. **Git work-tree guard:** Refuse `--insecure-storage` if the resolved state directory lies inside a git repository (walking parents for `.git`), preventing `HAPSU_CONFIG_DIR=./.hapsu` accidents.
4. **TOCTOU-safe read checks:** Open with `O_NOFOLLOW` (rejecting symlinks), call `fstatSync(fd)` on the open descriptor, verify `uid === process.getuid()` and `(mode & 0o077) === 0`, and read from the same `fd`. If permissions are too open, refuse to use the file and print `chmod 600 <path>` (noting WSL `/mnt/c` ignores POSIX `chmod` if path is on a Windows mount).
5. **Automatic cleanup on keychain save:** Saving a token to the OS keychain for `<accountId>` automatically removes `<accountId>` from `credentials.json` (and unlinks `credentials.json` if empty).

### 2.6 Single Shared Mutable `Redactor` on `Io` (B1)

Today, `main.ts:105` constructs a redactor solely from environment variables, while ~10 subcommand modules build their own redactors later. A token loaded from keychain would be unscrubbed if an error throws before the subcommand's own `redacting()` wrapper runs.

**Fix:**
- `main()` creates **one mutable `Redactor`** seeded with env secrets, wraps `rawIo`, and exposes `redactor` on `Io` (e.g., `io.redactor: Redactor`).
- `resolveDeployAuth()` registers every loaded token and `accountId` into `io.redactor` **immediately upon read** — before any Cloudflare API call, discovery, or error path can execute.
- Subcommands reuse `io.redactor` (calling `io.redactor.add(...)` for late secrets) rather than creating isolated parallel redactors, except `init.ts`'s intentional split between `progressRedactor` (scrubs new `writeKey`/`mcpToken`) and `outRedactor` (prints new `writeKey`/`mcpToken` once while still scrubbing `deploy`/`data`/`sql`/`account`).

---

## 3. Keychain Backend Architecture (`@napi-rs/keyring@2.1.2`)

### 3.1 Why `@napi-rs/keyring`

- Backed by Rust's [`keyring-rs`](https://github.com/hwchen/keyring-rs) with prebuilt N-API binaries (no `node-gyp` / C++ compiler required, no npm install scripts — compatible with pnpm `onlyBuiltDependencies`).
- Ships prebuilt binaries for macOS (`arm64`, `x64`), Windows (`x64`, `arm64`, `ia32`, well within Windows' 2,560-byte credential blob limit), Linux (`x64`/`arm64`/`arm` gnu & musl), and FreeBSD (`x64`).
- Calls native OS APIs directly (macOS Security Framework, Windows Credential Manager, Linux D-Bus Secret Service) — avoiding shell escaping bugs and token exposure in `ps` argv.

### 3.2 Packaging, Exact Pinning & `esbuild` Integration

1. **Pin exact version `"@napi-rs/keyring": "2.1.2"` under `optionalDependencies`** in `packages/cli/package.json`.
   - Exact pinning is **mandatory**: the Linux `{ linux: { store: "secret-service" } }` option exists in `2.1.2`; an older version would silently ignore the options bag and fall back to ephemeral `keyutils`. Exact pinning also locks the companion platform packages.
   - Placing it in `optionalDependencies` ensures `npx @hapsu/cli` never fails to install on unsupported architectures or `--omit=optional` CI installs.
2. **Externalize in `packages/cli/build.mjs`:**
   ```js
   external: [
     ...Object.keys(pkg.dependencies ?? {}),
     ...Object.keys(pkg.optionalDependencies ?? {}),
   ],
   ```
3. **Lazy CJS-safe loading** inside `packages/cli/src/cf/credentials.ts`:
   - `@napi-rs/keyring` is CommonJS. Load lazily via `createRequire(import.meta.url)("@napi-rs/keyring")` (or `const mod = await import("@napi-rs/keyring"); const api = mod.default ?? mod;`) only when stored credentials are actually accessed.
   - Catch **all** load errors (not just `ERR_MODULE_NOT_FOUND` — e.g., plain `Error` thrown by `index.js` when optional platform bindings are missing under `--omit=optional` or cross-platform lockfiles). Preserve the sanitized error detail so `hapsu auth status` and `HAPSU_DEBUG=1` explain *why* the keychain was unavailable instead of hiding it.

### 3.3 Critical Linux Persistence & Async Timeout Handling

1. **Pin persistent Linux Secret Service:**
   By default, `@napi-rs/keyring` silently falls back from D-Bus `secret-service` to in-memory kernel `keyutils` (which vanishes on reboot). Always pass:
   ```ts
   const opts = process.platform === "linux" ? { linux: { store: "secret-service" } } : undefined;
   ```
2. **Wrap construction in probe:** With `{ linux: { store: "secret-service" } }`, `new AsyncEntry(...)` itself throws when no Secret Service daemon is reachable (not only `getPassword()`). The availability probe MUST wrap construction.
3. **Use `AsyncEntry` with a timeout (~30s), never sync `Entry`:**
   Sync `Entry` blocks the Node event loop while macOS shows an ACL dialog or a locked Linux Secret Service waits on an unreachable GUI prompt (e.g., SSH with a session bus), freezing spinners indefinitely.
   - Use `AsyncEntry` with an `AbortController` timeout (e.g., 30s) and print a dim status hint (`Waiting for OS keychain approval...`) if an operation takes >1.5s.
   - Map user denial, timeout, and macOS `errSecInteractionNotAllowed` (SSH / headless) to `locked_or_denied` with an actionable message naming `CLOUDFLARE_API_TOKEN` as the immediate escape hatch.
   - Document that macOS "Always Allow" ACLs are per-`node` binary, so switching Node versions (`nvm`, Homebrew upgrade) may re-prompt once.
4. **Release check (`docs/release-runbook.md`):** Extend the clean-install package verification to run twice — once normally (asserting `@napi-rs/keyring` loads) and once with `--omit=optional` (asserting `hapsu --version` and env-token commands still work).

### 3.4 Testability via `CfDeps` Injection

Extend `CfDeps` (`packages/cli/src/io.ts`) with injectable `credentialStore?: CredentialStore` and `configDir?: string`:

```ts
export interface KeychainBackend {
  readonly name: string; // e.g. "macOS Keychain", "Windows Credential Manager", "Linux Secret Service"
  probe(): Promise<{ ok: true } | { ok: false; kind: "unavailable" | "locked_or_denied"; detail: string }>;
  get(accountId: string): Promise<string | null>;
  set(accountId: string, token: string): Promise<void>;
  delete(accountId: string): Promise<boolean>;
  /** Used by `hapsu auth logout --all` via `findCredentials("hapsu")` to sweep orphaned entries. */
  listAccounts(): Promise<readonly string[]>;
}
```

Unit/integration tests inject an in-memory `KeychainBackend` + temp `HAPSU_CONFIG_DIR` and never touch the host OS keychain or `~/.config/hapsu`.

---

## 4. Resolution Precedence, Discovery & Safety Rules

### 4.1 Environment Controls (Defined Once)

| Variable | Effect |
|---|---|
| `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` | Always highest priority; bypasses stored credentials without modifying them. |
| `HAPSU_NO_STORED_AUTH=1` | Hard-disables reading AND writing both OS keychain and `credentials.json` (and skips writing `config.json`). Set in `AGENTS.md`, `e2e/`, and `packages/cli/live/`. |
| `HAPSU_USE_STORED_AUTH=1` | Explicitly permits reading stored credentials even when `CI=true`. |
| `CI=true` / `CI=1` | Disables prompts AND skips stored credentials by default (unless `HAPSU_USE_STORED_AUTH=1`). If a stored credential was skipped, error output states why and names `CLOUDFLARE_API_TOKEN` / `HAPSU_USE_STORED_AUTH=1`. |
| `HAPSU_NON_INTERACTIVE=1` | Disables interactive prompts ONLY; still allows reading stored credentials on a local developer machine (for local scripts/piping like `hapsu status --json \| jq`) unless `CI=true` or `HAPSU_NO_STORED_AUTH=1`, **subject to the B4 irreversible-command gate**. |
| `HAPSU_CONFIG_DIR` | Overrides both config and state directory paths. |

### 4.2 Deploy Token & Account Resolution Order (`resolveDeployAuth`)

Used uniformly by `init`, `status`, `upgrade`, `webhook add`, `teardown`, and `import posthog`:

```text
1. Environment variable (CLOUDFLARE_API_TOKEN or CF_API_TOKEN):
   - Always wins; never auto-saved.
   - Always emit a one-line stderr notice (non-JSON and JSON-stderr):
       `Auth: environment (CLOUDFLARE_API_TOKEN)`
     If a stored credential also exists, append `(overrides saved token for account <short account id>)`; the saved account name is not printed (Cloudflare's default name carries the login email).
     If the env token resolves to a DIFFERENT account than `config.defaultAccountId`, print a
     prominent warning so a Wrangler env var from another project never silently targets the wrong account.

2. Stored credential (when env token is unset, NOT blocked by HAPSU_NO_STORED_AUTH=1 or CI):
   - Irreversible-operation gate (B4):
       If `options.irreversible === true` (i.e. `teardown` without `--dry-run`, or future `queue-delete-user` add)
       AND non-interactive (`!tty || --yes || --json || HAPSU_NON_INTERACTIVE=1`):
       REFUSE stored credentials and exit 2:
       "Refusing non-interactive destructive command with stored credentials. Pass CLOUDFLARE_API_TOKEN in the environment or run interactively in a terminal."
   - Target account selection:
       a. Explicit `--account-id` / `CLOUDFLARE_ACCOUNT_ID` / `CF_ACCOUNT_ID`
          (if unstored in interactive `init`, fall through to step 3 paste flow instead of erroring!)
       b. `config.defaultAccountId`
       c. If multiple accounts exist in `config.json` without a default: TTY picker; non-TTY -> UsageError.
   - Read token from keychain (or `credentials.json` if account's backend is `"insecure-file"`).
   - Register token + accountId into `io.redactor` IMMEDIATELY.
   - Emit stderr notice: `Auth: <backendName> · <AccountName> (<shortId>)`.

3. Interactive TTY prompt (when no env token, no stored token, and interactive TTY without --json/--yes/CI):
   - Reuses `resolveDeployTokenAndAccount()`.
   - ONLY when verified via full `checkDeployTokenDetailed` (NOT narrow `import` purpose! — B2):
     if keychain is available, prompt "Save deploy token to <OS Keychain> for future hapsu commands?" (default: Yes).
     If keychain is unavailable, remind to save in password manager and mention `hapsu auth login --insecure-storage` (do NOT prompt to write plaintext inside `init`).

4. Non-interactive without usable token -> fail fast with UsageError (exit 2), naming
   `CLOUDFLARE_API_TOKEN` and `hapsu auth login` (and noting if stored auth was skipped due to `CI=true` or `HAPSU_NO_STORED_AUTH=1`).
```

#### Handling Expired / Revoked Stored Tokens (B3 — Strict Verification Only)
- **Trigger ONLY when `/tokens/verify` (`verifyTokenDetailed`) explicitly returns `invalid`, `expired`, or `disabled`.**
- **NEVER trigger on HTTP 403 from a specific API endpoint** (a 403 indicates missing permission or account state like R2 `10042` — route to existing `blockers.ts` / `remediate.ts`).
- **NEVER touch or delete stored state when `verifyTokenDetailed` returns `unreachable`** (offline / network error).
- When confirmed revoked/expired in an interactive TTY:
  - Check `config.accounts[accountId]?.singleTokenInstances`:
    - **Default (separate-token) mode:** Reassure the user that replacing the deploy token does **not** interrupt live Workers or data ingestion.
    - **`--single-token` instance recorded:** Replace reassurance with an explicit warning that, if the instance was created with this saved token, its sinks, catalog maintenance and `hapsu-jobs` hold it (and `hapsu-mcp`, unless a separate SQL token was used) and are already failing. `config.json` records only the instance name, not which token init used (an env `CLOUDFLARE_API_TOKEN` takes precedence over the saved one, and `HAPSU_SQL_TOKEN` replaces the SQL token), so the warning is qualified. `hapsu init` does not replace the token, so the warning links the manual runbook (operations guide, credential rotation §4).
  - Offer `[Paste replacement deploy token (Recommended) / Open dashboard to create new deploy token / Remove stored token (logout) / Cancel]`.

### 4.3 Eligibility-Aware Instance Discovery (B6)

Extract and generalize `discoverHapsuInstances()` into `packages/cli/src/cf/discovery.ts`.

Query `api.listWorkers()` and `api.listBuckets()` in parallel — tolerating BOTH `403` (narrow import token) AND error code `10042` (R2 not enabled) on `listBuckets()`. Build a structured candidate record for each unique name matching `INSTANCE_RE`:

```ts
export interface DiscoveredInstance {
  readonly name: string;
  readonly workers: { readonly ingest: boolean; readonly mcp: boolean; readonly jobs: boolean };
  readonly bucket: boolean;
  readonly partial: boolean; // true when any of ingest/mcp/jobs/bucket is missing
}
```

Because `harness/tools/provision/provision.py` creates bucket+Pipelines stacks matching `INSTANCE_RE` with zero Workers, **each command declares its eligibility filter**:

| Command | Eligible Candidates | Non-Interactive Auto-Select (when 1 eligible)? |
|---|---|---|
| `status` | Any candidate (Workers or bucket — shows partial state) | **Yes** (read-only) |
| `upgrade` (all or `--only <app>`) | Has the target Worker(s) (`ingest`/`mcp`/`jobs`) | **No** (mutating — require `--name` in non-TTY / `--yes` / `--json`; allow `--dry-run` auto-select) |
| `webhook add` | Has `-ingest` Worker | **No** (mutating — require `--name` in non-TTY / `--yes` / `--json`; allow `--dry-run` auto-select) |
| `import posthog` | Has `-jobs` Worker (matches existing `import.ts:431`) | **Yes** (preserves existing behavior; `--dry-run` and workflow launch already confirmed/checked) |
| `teardown` | Any candidate (Workers or bucket; picker labels partial ones e.g. `(partial — bucket only)`) | **NEVER** (always require explicit `--name` in `--yes` / non-TTY; `--dry-run` may auto-select only if 1) |

**Selection Rules:**
- **0 eligible candidates:** Fail with clear message suggesting `hapsu init` (and if other stored accounts exist in `config.json`, mention `--account-id`).
- **1 eligible candidate:**
  - Interactive TTY: auto-select (for `teardown`, still requires typing the instance name to confirm!).
  - Non-interactive: auto-select ONLY for commands marked **Yes** above (plus `--dry-run`); otherwise fail closed requiring `--name`.
- **>1 eligible candidates:**
  - Interactive TTY: show `ui.select` picker labelling partial instances clearly. Pre-select `config.defaultInstance` (the instance last set up with `init` on this machine) **EXCEPT for `teardown`** (never pre-select the default/production instance in a deletion picker!). When nothing is preselected, the first row is "Choose an instance", and Enter on it asks again, so Enter never accepts an instance silently (amended 2026-12-19).
  - Non-interactive: fail closed with `UsageError` listing eligible candidates.
- Always include `instance` and `auth_source` in `--json` outputs so scripts can audit what was resolved.

### 4.4 `hapsu init` Integration

- **Stored deploy token present:** Reuse automatically (`Auth: macOS Keychain · Acme Corp`), AND in interactive mode when accounts are stored, allow choosing `"Use a different account / paste a new token"` (and make `--account-id <unstored>` fall through to the paste flow rather than erroring).
- **Fresh deploy token pasted:** Immediately after Phase 1A verification succeeds, prompt to save to OS keychain (default: Yes). If `--single-token` is active, warn before saving that storing it locally creates a third copy alongside Workers/sinks.
- **Incomplete instances noticed during `init` (without `--name`/`--label`):** Do **not** auto-resume or show a resume picker (partials in a shared account may be PoC stacks or another teammate's run). Print a one-line informational note with the exact `hapsu init --name <x>` and `hapsu teardown --name <x>` commands, and proceed to create a new instance. If the user then types that partial instance's label, ask "Continue setting it up?"; Yes continues it as `--name` would (same marker checks, then the plan and the Proceed confirmation), No asks for another label (amended 2026-12-19).
- **On completion:** Update `config.json` with `defaultAccountId`, `defaultInstance`, and `singleTokenInstances` (if `--single-token`). Never write `config.json` on `--dry-run`, `CI`, or `HAPSU_NO_STORED_AUTH=1`.

---

## 5. New `hapsu auth` Command Group (Lean v1)

Add `auth` to `COMMANDS` in `packages/cli/src/main.ts` with 3 subcommands (cutting `auth switch`, `--offline`, and `--no-browser` from v1):

| Command | Purpose | Key Flags |
|---|---|---|
| `hapsu auth login` | Store or replace a full Cloudflare Deploy token in OS keychain (or plaintext file with `--insecure-storage`), verify via `checkDeployTokenDetailed`, and set `defaultAccountId`. Works even when `CLOUDFLARE_API_TOKEN` is set in env (warns that env will keep overriding until unset). | `--account-id <id>`, `--with-token` (read from stdin), `--insecure-storage` |
| `hapsu auth status` | Show active auth source (`env` vs `keychain` vs `insecure-file` vs `none`), account display name & truncated ID, live token validity (and `expires_on` if present), storage health/load error details, and default instance. **Exits non-zero (1)** if no usable auth or token is invalid so scripts can test it. | `--json` |
| `hapsu auth logout` | Remove stored deploy token from OS keychain AND `credentials.json` (idempotent). `--all` also sweeps via `findCredentials("hapsu")` to clear orphaned entries even if `config.json` was deleted. Prints a reminder that logout does **not** revoke the token at Cloudflare, with the dashboard revoke link. | `--account-id <id>`, `--all`, `--yes` |

### 5.1 Honest `--insecure-storage` Warning Copy

```text
⚠ Warning: Plaintext credential storage (--insecure-storage)
  Your Cloudflare deploy token will be written in plaintext to:
    ~/.local/state/hapsu/credentials.json (permissions: 0600)
  Unlike an OS keychain, this file is stored unencrypted on disk and can be
  exposed through backups, dotfile sync, or accidental reads/commits.
  Prefer an OS keychain or pass CLOUDFLARE_API_TOKEN from a secret manager.
```

---

## 6. Impact on Existing Commands

| Command | v1 Scope | Notes |
|---|---|---|
| `init` | Included | Reuses stored deploy token; prompts keychain save after Phase 1A; updates `defaultAccountId`/`defaultInstance`. |
| `status` | Included | Stored auth + eligibility-aware discovery (`--name` optional in TTY & non-TTY when 1 candidate). |
| `upgrade` | Included | Stored auth + eligibility-aware discovery (`--name` optional in TTY & `--dry-run`; mandatory in non-TTY mutations). |
| `webhook add` | Included | Same as `upgrade` (requires `-ingest` Worker). |
| `teardown` | Included | Stored auth in TTY only (**B4**: non-TTY requires env token); `--name` optional in TTY (no default pre-select; typed confirm still required) and mandatory in non-TTY; cleans deleted instance from `config.json`. |
| `import posthog` | Included | Reads stored deploy token if present (never saves narrow import-only tokens — **B2**); uses shared `discovery.ts` (`-jobs` eligible). |
| `queue-delete-user` | **Phase 2** (deferred) | `--name <instance>` shipped in #333 (bucket = instance name, no API call). Future: allow stored auth for `list`/`--dry-run` and TTY `add` only (B4 gate for `--yes`). |
| `tool call` | **Unchanged** | Keeps env-only `BASIN_SQL_TOKEN` and explicit `--account-id`/`--bucket` (deploy token intentionally lacks `R2 SQL Read`). |

---

## 7. Implementation & Module Plan

1. **`packages/cli/src/io.ts` & `packages/cli/src/main.ts`** — Single mutable `Redactor` on `Io` (B1), register `auth` command, extend `CfDeps` with `keychain` & `configDir`.
2. **`packages/cli/src/cf/config-store.ts`** — XDG config/state path resolution, atomic `wx` `0600` writes, `zod` v1 schema, forward-compat read-only guard (`version > 1`) and corrupt-file rename backup (B7).
3. **`packages/cli/src/cf/credentials.ts`** — `KeychainBackend` interface, lazy CJS-safe `@napi-rs/keyring@2.1.2` adapter (`AsyncEntry` + 30s timeout + Linux `{ linux: { store: "secret-service" } }` pinned), POSIX-only TOCTOU-safe `InsecureFileStore` (`O_NOFOLLOW` + `fstat` + git-tree refusal), unified `StoredAuthManager` (auto-cleans plaintext on keychain save; sweeps via `findCredentials` on `logout --all`).
4. **`packages/cli/src/cf/discovery.ts`** — Eligibility-aware `discoverAccountInstances(api)` (Workers + Buckets, tolerating 403 & `10042`) and `resolveInstance()` (B6).
5. **`packages/cli/src/cf/auth-resolver.ts`** — Unified `resolveDeployAuth()` implementing §4.1–§4.2 precedence, B4 irreversible gate, B1 immediate redaction, B3 strict `/tokens/verify` revocation recovery, and cross-account env-override warnings.
6. **`packages/cli/src/commands/auth.ts`** — `hapsu auth login | status | logout`.
7. **Command wiring:** `packages/cli/src/commands/cf.ts`, `packages/cli/src/cf/init-wizard.ts`, `packages/cli/src/cf/init.ts`, `packages/cli/src/commands/import.ts`.
8. **Packaging & Process:**
   - `packages/cli/package.json` (`optionalDependencies: { "@napi-rs/keyring": "2.1.2" }`) & `packages/cli/build.mjs` (externalize `optionalDependencies`).
   - Update `AGENTS.md` (add `HAPSU_NO_STORED_AUTH=1` rule for agents & test harnesses, add `packages/cli` to ownership table), the task issue (human decision record relaxing "never stored on disk"), `docs/release-runbook.md` (dual clean-install check), `docs/guides/getting-started.md`, `docs/guides/operations.md`, and `packages/cli/README.md`.

---

## 8. Verification & Test Plan

- **Unit & Integration Tests (`packages/cli/test/`):**
  - `redaction-stored-auth.test.ts`: Throw an error containing a stored token immediately after `resolveDeployAuth()` and assert `main()`'s top-level stderr output is scrubbed (B1).
  - `config-store.test.ts`: XDG/Windows/`HAPSU_CONFIG_DIR` paths, atomic `wx` `0600` writes, `version > 1` read-only preservation (B7), corrupt JSON rename backup (B7).
  - `credentials.test.ts`: `AsyncEntry` timeout & `locked_or_denied` mapping, Linux `{ linux: { store: "secret-service" } }` option verification, `O_NOFOLLOW` symlink rejection & `0644` refusal, git work-tree refusal, Windows `--insecure-storage` rejection, automatic plaintext cleanup on keychain save, `logout --all` sweeping orphaned keychain entries.
  - `auth-resolver.test.ts`: Strict precedence (env > keychain > insecure-file > TTY prompt > fail), `HAPSU_NO_STORED_AUTH=1` / `CI=true` / `HAPSU_USE_STORED_AUTH=1`, B2 narrow import token never saved, B3 403 not treated as revocation & `unreachable` leaves state untouched, B4 non-interactive `teardown` refusing stored credentials, env-vs-defaultAccount mismatch warning, `--single-token` rotation warning copy.
  - `discovery.test.ts`: Eligibility matrix (B6) across Workers + PoC bucket-only stacks + partial instances, 403 and `10042` bucket tolerance, non-interactive mutation refusing auto-select, `teardown` picker not pre-selecting `defaultInstance`.
  - `auth-command.test.ts`: `auth login` (TTY, `--with-token`, `--insecure-storage`, env-override warning), `auth status` (exit 0/1, `--json`, `expires_on`, insecure warning), `auth logout` (`--all`, revoke reminder).
- **Packaging & Live Smoke Checks:**
  - `pnpm --filter @hapsu/cli build` verifies `@napi-rs/keyring` is externalized cleanly.
  - `pnpm check` passes across workspace.
  - Clean-install release check: normal install (binding loads) AND `--omit=optional` install (`hapsu --version` and env-token commands pass).
  - Linux CI smoke test without D-Bus asserting `new AsyncEntry(..., { linux: { store: "secret-service" } })` throws as expected (no silent `keyutils` fallback).
  - Local macOS Keychain roundtrip smoke test using isolated `hapsu-smoke-<uuid>` service name with cleanup.

---

## 9. Decisions Needed Before Implementation (Human Sign-Off)

The v2 draft adopts Claude's recommendations on all 7 blocking items and scope cuts. Confirm these 4 policy points before opening a task issue and starting implementation:

1. **Relaxing "never stored on disk" policy:** Record the human decision in the task issue allowing prompted OS keychain storage (default Yes) + explicit POSIX `auth login --insecure-storage` (only for the full Deploy token), while setting `HAPSU_NO_STORED_AUTH=1` in `AGENTS.md` and automated harnesses.
2. **B4 Irreversible-command gate:** Confirm that `hapsu teardown` (non-`--dry-run`) cannot run non-interactively (`--yes` / non-TTY) from stored credentials and requires either a TTY with typed confirmation or `CLOUDFLARE_API_TOKEN` in env.
3. **Token TTL & future narrower "operate" token (v2):** Recommend setting a TTL in Cloudflare's token template instructions and display `expires_on` in `hapsu auth status` (v1), while deferring a narrower day-two "operate" token (without Access Edit / Billing Read) to v2.
4. **User-owned multi-account tokens:** When a user pastes a user-owned token visible across multiple Cloudflare accounts, store it keyed under the selected `cf-deploy:<accountId>` (one entry per chosen account, keeping the storage model uniform).
