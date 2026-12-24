# Studio Remote against isolated Web

This opt-in Vitest suite runs Studio's real receiver and in-memory SQLite against
Web's local Yamaha API, GoTrue and Postgres. It uses two synthetic project rows
and a phone API client, not the Electron renderer, a physical phone or a DAW.
It checks pairing, exact and missing project matches, ambiguous and successful
share selection (no link promised), an empty queue and session revocation.

Use Node 22 and run `npm run test:setup-native` after installing dependencies.
Start Web per its `scripts/local-yamaha/README.md` in a **disposable loopback-only
network namespace** with no other Studio clients. In the same namespace, from
this checkout, with shell tracing disabled:

```sh
(
  source "${WAVI_NATIVE_STATE_DIR:-$HOME/wavi-native}/secrets.env"
  export WAVI_RISHI_PASSWORD
  node_modules/.bin/vitest run --config e2e/vitest.local.config.mjs
)
```

The test rejects non-loopback interfaces and redirects. It revokes its pairing
but leaves a desktop token record and receipt history in the disposable Web DB.
Discard that state after testing. No hosted credentials or mock API are needed.

# Real-app assistant end-to-end run

Launches the actual Electron window (not a component harness), signs in against a loopback
stand-in for the Wavi API, indexes a fixture Ableton project from a disposable HOME, types
commands into the Agent composer, and saves what the composer showed.

Nothing real is touched: the profile is `WAVI_USER_DATA_DIR` under the output folder, HOME is
a temp folder, and every API call goes to `127.0.0.1`.

```sh
npm run build:electron
npx vite --port 5173 --strictPort &          # the unpackaged app loads the renderer from here
node e2e/mock-api.cjs &                       # loopback API on 18080 (MOCK_API_PORT to change)
mkdir -p /tmp/wavi-e2e/home
xvfb-run -a node e2e/assistant.e2e.cjs "$PWD" /tmp/wavi-e2e   # drop xvfb-run on a Mac
```

Output in the folder you pass: `transcript.txt` (command and composer text), `cmd-NN.png` per
command, `01-signed-in.png`, `02-project.png`, `app.log`. Set `E2E_COMMANDS` to commands
separated by `||` to run others.

Requirements: Playwright (`require('playwright')`), the Electron binary
(`node node_modules/electron/install.js` if dependencies were installed with scripts off), and
better-sqlite3 rebuilt for Electron (`npx electron-rebuild -f -w better-sqlite3`).

Limits: no plugin scan on Linux, so plugin checks report "not scanned"; the fixture WAVs are
placeholders without audio metadata, so they are not counted as indexed stems; no DAW runs, so
Live seek and FL Studio actions report their honest unavailable states.
