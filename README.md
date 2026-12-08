# FlowLink

FlowLink is a Windows desktop application for recording browser workflows, storing them as structured action traces, and replaying them with Playwright. It combines an Electron user interface with a local recorder/executor engine and can attach to embedded web views through Chrome DevTools Protocol (CDP).

## Features

- Record browser actions inside the Electron app
- Create task profiles and keep multiple recordings per task
- Replay flows with ordered steps, assertions, variables, and waits
- Record tab opens/switches and direct navigation, and parameterize recorded text inputs in Reference
- Record HTML5 drag-and-drop as replayable drag steps; SSO/login redirects are detected automatically and recorded as optional steps that replay skips when the redirect already happened
- Edit Process groups with manual waits and assertion-based branches (maximum three visits per group per replay)
- Open replay tabs through native Electron views and start every Test entry with a fresh single-tab browser
- Capture element evidence, screenshots, dialogs, downloads, and frame/tab context
- Resolve elements through multiple candidates and stable fingerprints, with one shared "unique among visible elements" semantic on both record and replay sides (hidden template copies no longer turn a semantic match into an ambiguity failure); steps left with only structural selectors are flagged for review at record time
- Re-record flows and review execution artifacts
- Replay the required flow prefix before re-recording or inserting a process node, then continue from the resulting browser state
- Persist tasks and recordings in the Electron user-data directory
- Package the application as a Windows x64 ZIP

## Requirements

- Windows x64
- Node.js 20 or newer
- npm
- Electron and Playwright dependencies installed from `package-lock.json`

## Install and run

```powershell
npm install
npm run start
```

Development mode opens Electron DevTools:

```powershell
npm run dev
```

Both commands run `scripts/start.mjs`, a plain Node launcher (build first, then start Electron) that works in any shell — including agents and non-PowerShell terminals. It accepts `--dev`, `--pi-system-proxy`, and `--pi-proxy=<url>` (the legacy spellings `-Dev`/`-PiSystemProxy`/`-PiProxy` are also accepted). On Windows the launcher switches the current console's code page to UTF-8 (best effort, scoped to this console session), so Chinese diagnostic logs stay readable both in the terminal and in redirected output.

The build command generates:

- `dist/main.js` and `dist/main.js.map`
- `dist/pi-agent-worker.js` and its map
- `dist/preload.cjs` and `dist/preload.cjs.map`
- `dist/renderer-vendor.js` / `dist/renderer-vendor.css` (vendor bundle for the renderer)
- `dist/rrweb-inject.js` and `dist/rrweb-replay.css` (screen-recording capture/replay)

The recorder loads its capture script from `engine/recorder/capture/capture.js`.

```powershell
npm run build
```

## Package for Windows

```powershell
npm run package
```

The package script bundles the app with `electron-packager` and produces:

- `release\FlowLink\` — the app folder; `FlowLink.exe` runs portably (no installer). App data lives under `%APPDATA%\flowlink\` (tasks, flows, artifacts, logs), never inside the app folder.
- `release\FlowLink-Windows-x64.zip` — the distributable; extracting it yields the same `FlowLink\` folder.

## Quick workflow

1. Create or select a task.
2. Enter an HTTP or HTTPS start URL.
3. Start recording.
4. Perform browser actions.
5. Stop recording to save the flow and artifacts. If no steps were captured, Stop asks for confirmation and exits without creating a recording.
6. Run the recording to replay it in the embedded browser. Native tab creation and its first navigation replay as one `openTab` action.
7. Inspect screenshots, step results, downloads, and execution logs.

In Process, the flow is shown as a graph: group cards (still the editing unit — select, group menu, step right-click Modify/Break) are laid out automatically with real connections (solid fall-through, labeled 是/否 condition branches, dashed back-edges), AI-merged parts from different recordings appear as independent chains with per-source coloring, and a replay overlays its state on the same graph (step dots, group outlines, walked edges highlighted, untaken branches dimmed). Add groups and manual steps to a saved flow; conditions must be the final step in a group and branch to existing groups; a user-operation wait pauses replay until Continue is selected. Recorded text inputs and single-select dropdowns appear in Reference as variables (edit their values before replay), with password values kept secret.

When a recording contains a login segment, its `REFINED…` twin restructures it into a gate group plus a tolerant sign-in group: a condition on a target-page element sends an already-logged-in replay straight to the business steps, while optional credential steps are skipped when they do not apply (for example a remembered SSO session that only asks for the account). A failed sign-in still fails the run at a closing assertion instead of silently continuing.

Deleting a recording removes its Flow and recording artifacts. Deleting a task removes all of its recordings and files; closing a new taskflow before saving discards recordings created in that draft.

## Project layout

```text
electron/               Electron main process (assembly, IPC, domain coordinators) and preload
renderer/               Desktop UI: namespace-IIFE modules loaded by renderer/index.html,
                        entry renderer/boot.js; each domain directory carries its own stylesheet
engine/
  schema/               Flow JSON schema, migration, parsing, and validation
  recorder/             Capture script, event coalescing, planning, and profile handling
  resolver/             Element candidate and frame resolution
  reference/            Reference object types, validation, and labels
  executor/             Replay, self-healing, artifacts, tabs, dialogs, and downloads
tests/                  Node test suite (engine, electron, renderer, architecture contracts)
scripts/                Launcher and maintenance tools (build.mjs / package.mjs live at the root)
config/                 Runtime configuration (Pi settings, prompts, models, skills)
resources/              Packaging icons
release/                Package output
dist/                   Generated build output
```

See [Architecture](docs/architecture.md), the [Technical Architecture Guide](docs/technical-architecture.md),
[Contributing](CONTRIBUTING.md), and [Agent Instructions](AGENTS.md).

## Generated data

Electron user data is used for persistent application state:

```text
<userData>\flowlink\tasks.json
<userData>\flowlink\flows\*.json
<userData>\flowlink\artifacts\<flowId>\...
```

Flow artifacts use absolute paths in task metadata, while flow files retain relative artifact references where supported. Replay artifacts are stored under:

```text
artifacts\<flowId>\runs\<runId>\
  result.json
  <stepIndex>\before.png
  <stepIndex>\after.png
  <stepIndex>\snapshot.json
  <stepIndex>\log.txt
```

## Security notes

- The preload script exposes only a small `window.flowlink` API to the renderer.
- Navigation is limited to HTTP and HTTPS URLs.
- Password values in recorded flow steps must be represented as `{{variable}}` templates.
- Storage-state files contain cookies and local storage credentials; treat them as secrets and do not commit them.
- Artifact and download path helpers sanitize generated path segments.
- External navigation requested by embedded pages is redirected into the embedded browser.

## Status and scope

Validation is automated: run `npm run build`, `npx tsc --noEmit`, `npm run lint`
(ESLint; the JSDoc rules are errors), and `npm test` (the Node test suite under
`tests/`, including architecture-contract tests). Before completing a change,
run the full suite and add targeted tests for new engine behavior.

## FlowForge recorder compatibility

FlowLink now writes a FlowForge-compatible evidence sidecar (`flowforge-recording.json`) beside the executable Flow IR. See [`docs/FLOWFORGE_MERGE.md`](docs/FLOWFORGE_MERGE.md) for the capture model, schema mapping, privacy behavior, known gaps and Windows validation checklist.


### Pi Coding Agent (optional)

FlowLink integrates Pi in-process using `@earendil-works/pi-coding-agent` (not the Pi CLI). The SDK is loaded only when the Pi feature is first used, not during app startup. Configure the provider/model in `config/pi-settings.json`; copy `config/pi-auth.example.json` to `config/pi-auth.json` and add the matching provider API key for development. For an OpenAI-compatible private endpoint, set the provider to `custom` and copy `config/models.example.json` to `config/models.json`, then set its endpoint and model ID. The local `models.json` and credentials file are Git-ignored. Packaged builds read credentials from the app's user data directory. All Pi prompts — the session system prompt, auto-refine and refine generation prompts, and AI-pane advice prompts — are maintained in `config/prompts.json` as `{{placeholder}}` templates; generation prompts require business-stage grouping and plain-language, non-technical step labels.

To route Pi requests through a proxy, set `HTTPS_PROXY` (and optionally `HTTP_PROXY` / `NO_PROXY`) in the environment before launching FlowLink. For example, in PowerShell:

```powershell
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:HTTP_PROXY = $env:HTTPS_PROXY
npm start
```

Alternatively, pass a proxy option at launch. For a packaged build, use `FlowLink.exe --pi-system-proxy` to resolve the Windows system proxy/PAC for the configured model endpoint, or `FlowLink.exe --pi-proxy=http://127.0.0.1:7890` to specify a proxy directly. An explicit `--pi-proxy=...` takes precedence if both options are present. Supported explicit schemes are `http`, `https`, and `socks5`.

In development, use `npm start -- --pi-system-proxy` or `npm start -- --pi-proxy "http://127.0.0.1:7890"` (the PowerShell spellings `-PiSystemProxy`/`-PiProxy` also work); `npm run dev -- --pi-system-proxy` also enables DevTools. Proxy credentials can be included in the proxy URL if required; avoid sharing or saving authenticated proxy URLs. These options apply to Pi's Node requests only; Chromium browser traffic has separate proxy settings. The AI pane offers post-recording advice and replay-failure diagnosis; `@` mentions attach recordings of the current task to a request, and the Refine button generates a refined material from one or more analyzed recordings via preset options plus free text. After a recording stops, FlowLink also auto-generates a sanitized `REFINED…` twin (disable with `autoRefine: false` in `config/pi-settings.json`). Refined materials are always saved as new recordings; the original recording is preserved. When a Test run fails, the AI pane also offers "AI Continue": an assisted loop that re-runs program replay and hands only the failed step to a browser-use agent attached to the embedded browser (failure scene preserved, AI badge per step, secrets redacted, domain-bounded, stoppable at any time), then resumes program replay from the next step — at most 6 single-step interventions per test run, stopping when the same step defeats the AI twice, with no full-takeover entry. The takeover itself never modifies the source recording. See `docs/FLOWFORGE_MERGE.md` for the full workflow and validation checklist.
