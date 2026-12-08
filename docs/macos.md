# macOS Installation

This adaptation is based on upstream 1.1.3, commit
`886dbb719651b5d99e5428df69200f3817424156`.

## Build And Install

Use Node.js 22.13 or newer and the Xcode Command Line Tools on macOS 13 or newer.

```sh
npm ci
npm run dist:mac
```

The resulting application is `release/IEXA.app`. Move it into `/Applications`
and open it. Existing application data stays under
`~/Library/Application Support/IEXA-WIN/workspace`.

The preparation step reuses the pinned official Electron runtime, the working
node-pty prebuild, portable upstream JavaScript, Pyright, and an official Ruff
wheel. It compiles the Swift desktop bridge and the adapted TypeScript
modules. A node-pty rebuild runs only if its prebuild fails under Electron.
Downloaded tools are checked against their pinned manifests or official hashes.

## Platform Behavior

- The IDE and terminal use Bash with literal argument quoting and exit markers.
- The native desktop bridge uses macOS Accessibility, CoreGraphics, and Vision.
- Background input supports semantic AXPress and AXValue operations.
- Windows isolated desktops are unavailable on macOS.
- The application includes native macOS menus and Command shortcuts.
- Windows-only automatic updates are disabled for this macOS package.
- Enabled MCP servers reconnect when the application starts.
- macOS voice input uses the system Speech framework and on-device recognition
  when available. The first use requests microphone and speech permissions.
- Screenshot annotation uses a native window or screen capture on macOS.
- Local ad-hoc signing keeps a stable designated application identifier so
  rebuilding does not change the identity used for subsequent privacy grants.

For read-aloud audio, install its pinned Python dependency once:

```sh
node scripts/install-macos-speech.cjs
```

This creates a dedicated environment under the application workspace. A custom
workspace can be supplied as the script's first argument. The application
automatically uses that environment; `IEXA_TTS_PYTHON` remains an explicit override.

Enable IEXA in System Settings > Privacy & Security > Accessibility and Screen
Recording before using desktop control. Permissions granted to a terminal do
not establish that the installed application has these permissions.

## Validation

```sh
node node_modules/typescript/bin/tsc --noEmit
node --test tests/ide-run-planner.test.js tests/ide-agent-ui.test.js tests/desktop-control.test.js tests/desktop-live-state.test.js
node scripts/vendor-python-language.cjs --check
node --test --test-name-pattern='real pinned Pyright' tests/ide-python-language.test.js
codesign --verify --deep --strict /Applications/IEXA.app
```

Validate a real conversation with a tool call in the installed app, then
validate desktop observation from that same app. A native helper launched by a
terminal is a separate permission context and is not a substitute for the
in-application desktop check.
