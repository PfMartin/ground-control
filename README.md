# Ground Control

A minimal browser chat client for the Pi HTTP/SSE server described in [FRONTEND_INTEGRATION.md](./FRONTEND_INTEGRATION.md). It supports streamed Markdown, backend selection, local transcript history, tool status, and Pi extension dialogs.

## Run the local demonstration

Requires Node.js 22.12+ on the Node 22 line, Node 24, or Node 26+.

```sh
npm install
npm run example                                      # terminal 1
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort  # terminal 2
```

Open `http://127.0.0.1:5173`, select **Local example**, click **Connect**, and enter the demo-only token `local-example-token`. The example server listens on `http://127.0.0.1:8787` and allows exactly that browser origin. It streams deterministic replies; it does **not** call an AI model and is **not** production infrastructure. Send `/demo-dialog` to try an extension confirmation dialog.

```sh
npm test       # unit, UI, and example-backend integration tests
npm run build  # type-check and create production build in dist/
```

## Host the frontend with Docker Compose

The GitHub Actions workflow tests the app on pushes to `main`, pull requests, and manual runs. It publishes `ghcr.io/pfmartin/ground-control` for **linux/amd64** and **linux/arm64** only when a new Git tag starting with `v` is pushed to GitHub. A tag such as `v1.0.0` publishes the matching image tag, `latest`, and `sha-<full-commit-sha>`. Branch pushes, pull requests, manual runs, and updates to existing tags do not publish an image.

To publish a release, tag a commit containing the workflow and push the new tag:

```sh
git tag v1.0.0
git push origin v1.0.0
```

After the workflow has run, copy [`compose.yml`](./compose.yml) to your home server and run:

```sh
docker compose pull
docker compose up -d
```

Open `http://HOMESERVER-IP:8080` from your browser. To update later, run the same two commands again. The Compose file defaults to the `latest` image, port `8080`, and all network interfaces. To change these, create a `.env` file next to `compose.yml`, for example:

```dotenv
# Bind only to localhost for a reverse proxy, and pin a published version.
GROUND_CONTROL_BIND=127.0.0.1
GROUND_CONTROL_PORT=8080
GROUND_CONTROL_IMAGE=ghcr.io/pfmartin/ground-control:v1.0.0
```

You can also export these variables in the shell before running Compose.

GitHub packages can initially be private. Make the packages public in GitHub's package settings, or authenticate on the home server with `docker login ghcr.io` using a token with access to the frontend and backend packages as needed. The frontend workflow uses `GITHUB_TOKEN` with package-write permission; no registry password needs to be added to the repository.

The frontend image serves **only the frontend**; it does not include or proxy an agent backend. To run the real backend in the same Compose stack, see [Host the backend in the same stack](#host-the-backend-in-the-same-stack) below. Alternatively, connect to an existing backend as described in [Connect to a real server](#connect-to-a-real-server).

The container serves plain HTTP without authentication. Use it only on a trusted network, or bind it to localhost and put it behind an authenticated HTTPS reverse proxy. The page and backend should use HTTPS in deployed setups; browsers block insecure HTTP backend requests from an HTTPS page. Switching the frontend's origin (for example, from HTTP to HTTPS) also gives it separate browser-local settings and history.

To build and test the image locally instead of pulling it:

```sh
docker build -t ground-control:local .
bash scripts/smoke-container.sh ground-control:local
GROUND_CONTROL_IMAGE=ground-control:local docker compose up -d
```

### Host the backend in the same stack

The optional `backend` profile in `compose.yml` starts the real [`pi-base`](https://github.com/PfMartin/pi-base) server alongside the frontend. It uses `ghcr.io/pfmartin/pi-base:latest` by default; set `PI_SERVER_IMAGE` in the Compose `.env` file to pin a different image or tag. Copy both `compose.yml` and `.env.backend.example` to the server, then prepare the backend's separate configuration and data directories:

```sh
cp .env.backend.example .env.backend
chmod 600 .env.backend
mkdir -p backend-data/workspace backend-data/resources backend-data/pi-agent
chmod 700 backend-data/pi-agent
```

Edit `.env.backend`: replace `AUTH_TOKEN=change-me` with a unique random token of at least 16 characters without whitespace (for example, generate one with `openssl rand -hex 32`); set `ALLOWED_ORIGINS` to the **exact browser page origin**, including scheme and port; and configure a Pi-supported provider, model and credentials. The example origin `http://127.0.0.1:8080` works only when the browser is on the server itself. For remote access, use your browser-facing HTTPS origin instead. Multiple origins may be comma-separated. Keep this file private; it is passed to the backend, not baked into the frontend image.

On Linux, set `PI_UID` and `PI_GID` in the Compose `.env` file to the output of `id -u` and `id -g` for a non-root user, respectively, and create the directories above as that user. The backend runs with that UID/GID so it can write to the workspace and its dedicated credential directory. If these variables are not set, Compose uses UID/GID `10001`; make sure that user can write the mounted directories. Rootless Docker, user namespaces and Docker Desktop may require different ownership settings.

```sh
docker compose --profile backend pull
docker compose --profile backend up -d
docker compose --profile backend logs -f pi-server
# On the home server, check the backend listener:
curl -f http://127.0.0.1:8787/health
```

Use the profile on future `pull` and `up` commands to update both services. `backend-data/workspace` is the writable shared workspace, `backend-data/pi-agent` holds private persistent Pi credentials, and `backend-data/resources` is mounted read-only for explicitly approved resources. These directories and both `.env` files are ignored by Git. The image does not include optional skills; place approved resources in the resources directory and explicitly enable them in `.env.backend` if needed. Do not mount a personal Pi configuration directory into this shared service.

For GitHub Copilot OAuth, set `PI_PROVIDER=github-copilot` and a model available to your account in `.env.backend`, then run Pi once with the same credential directory:

```sh
docker compose --profile backend run --rm --workdir /workspace \
  -e PI_CODING_AGENT_DIR=/home/pi/.pi/agent \
  --entrypoint /app/node_modules/.bin/pi pi-server
```

In Pi, run `/login`, choose GitHub Copilot, complete the device login, and exit. Restart the backend with `docker compose --profile backend up -d`. See the [pi-base documentation](https://github.com/PfMartin/pi-base) for other providers and configuration options.

By default, the backend is published only on the home server's `127.0.0.1:8787` (configurable with `PI_SERVER_BIND` and `PI_SERVER_PORT`). For a browser on the server itself, add `http://127.0.0.1:8787/` as a backend in the app and enter the token from `.env.backend`. For remote browsers, put the backend behind a trusted HTTPS reverse proxy and use its **browser-reachable** URL in the app. The Compose service name `pi-server` is only resolvable inside the Docker network, and `127.0.0.1` in a browser refers to that browser's device, not the home server. The proxy must preserve the frontend `Origin`, disable SSE response buffering and allow long-lived requests; avoid logging authorization headers or session IDs, and restrict unauthenticated health and metrics endpoints. See [Connect to a real server](#connect-to-a-real-server) for details.

The backend gives anyone with the shared token access to Pi tools, the shared workspace and provider credentials. Use only with trusted users, restrict network access, and use an authenticated TLS proxy outside a private local environment. The Compose profile does not provide TLS or a proxy.

## Connect to a real server

Add a named backend using its HTTP(S) base URL, e.g. `https://pi.example.com/`. Enter its shared bearer token when connecting. The app opens an authenticated SSE stream with `POST /sessions`, then waits for `server_ready` before allowing prompts. Commands use authenticated `POST /sessions/{sessionId}/commands`. This requires the updated SSE version of pi-base; WebSocket-only backends are no longer supported. Update both frontend and backend images together. There is no automatic reconnect or replay.

The server must allow the browser's **exact page origin**, including scheme and port, in `ALLOWED_ORIGINS`. Use HTTPS via a trusted proxy. For a prefix such as `https://example.com/pi/`, the app uses `/pi/sessions` and `/pi/sessions/{id}/commands`; configure the proxy to strip `/pi`, preserve `Origin`, disable buffering, and permit long-lived streams. Both endpoints for a session must reach the same backend instance. Prevent proxy logs or tracing from recording Authorization headers or session IDs. HTTP to non-loopback hosts requires explicit confirmation because it exposes the bearer token.

The default per-backend command body limit is 131,072 bytes. If the server's `MAX_MESSAGE_BYTES` differs, edit the backend to match. The whole UTF-8 JSON body, not just prompt text, must fit; messages and dialog values also have the server's 131,072 UTF-16 code-unit limit. The client limits a single incoming SSE event to 16 MiB.

## Sessions and interaction

- Earth & Linen is the default light theme. Use the theme switch in the header to choose the original SSP dark theme; the choice is stored locally in your browser.
- One connection owns one fresh in-memory Pi session. Disconnecting, switching backends, reloading, or a server timeout destroys it. Retained local transcripts are labeled historical; a new agent does not see them. Prompts are never replayed automatically.
- Send with Enter and insert a newline with Shift+Enter. One prompt is allowed at a time; the UI waits for `agent_settled`, not merely a prompt response or `agent_end`. A timed-out command has an **unknown outcome** and is never automatically resent. Wait for a late response or disconnect to start a fresh session.
- **Stop** requests `abort`; it does not imply immediate completion. Command requests are ordered, so Stop waits for any earlier command POST to be delivered. A stalled delivery times out after 30 seconds and closes the session without retrying. **New session** asks Pi to reset and clears prior local history only after Pi confirms success; an extension can cancel that request. When disconnected, **Clear history** only removes the local historical transcript.
- Extension `select`, `confirm`, `input`, and `editor` dialogs can appear even before readiness. They require a deliberate user response or cancellation and may expire. Tool names and status are displayed transiently; arguments, results, thinking blocks, and provider metadata are not displayed or stored. Steering, follow-ups, attachments, model selection, and client-specified workspaces are not supported.

## Security and privacy

The bearer token is a **shared server secret**, not a per-user credential. It grants trusted users access to Pi's configured tools and shared workspace, potentially including code execution and access to server files, environment, and network. Do not expose the server to untrusted users. The app keeps entered tokens only in memory until reload and does not store them in URLs or browser storage, but a browser cannot hide a shared secret from its user or from successful XSS. Use an independently authenticated proxy if that is unacceptable.

Endpoint settings and transcript text, including partial responses and provider errors, are stored unencrypted in browser local storage for this app's origin. Anyone with access to the browser profile can read them. Multiple tabs are not synchronized and can overwrite one another's changes. Storage failures are shown in the UI. Older provisional-protocol endpoint and transcript data is migrated; legacy non-root URLs or URLs that had query strings must be reviewed before connecting, and old query strings are discarded.

Raw HTML is not rendered in Markdown and unsafe link schemes are filtered. Markdown images can still request remote URLs and disclose network information to image hosts. The application does not display or persist tool arguments, tool results, or thinking data, although the backend sends such events to the browser.

For exact message and extension dialog contracts, authenticated SSE requirements, and backend operational guidance, see [FRONTEND_INTEGRATION.md](./FRONTEND_INTEGRATION.md).
