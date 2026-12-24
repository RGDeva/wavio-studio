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
