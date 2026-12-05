# Ground Control: Pi HTTP/SSE integration

This guide describes the browser-facing API implemented by the SSE version of `pi-base` (Pi 1.5.0). It replaces the former WebSocket API; update and deploy both frontend and backend images together. The authoritative server contract is the `pi-base` README.

## Security and deployment

The shared bearer token grants trusted users access to Pi tools, the shared workspace, environment and provider credentials. This is not a multi-tenant security boundary. The app keeps the token only in memory and stores transcripts and endpoint settings unencrypted in browser storage. Treat model output, tools, extensions, and Markdown as untrusted; do not log secrets, prompts, tool data, authorization headers, or session IDs.

Use HTTPS and a trusted proxy outside local development. Set `ALLOWED_ORIGINS` to the browser's exact page origin, including scheme and port. The proxy must preserve `Origin`, disable SSE buffering, support long-lived HTTP responses, and send all commands for a session to the same backend instance. With a base URL such as `https://example.com/pi/`, strip `/pi` when forwarding `/pi/sessions` and `/pi/sessions/{id}/commands` to the backend. `ALLOWED_ORIGINS=*` is for testing only; authentication remains mandatory. Restrict unauthenticated health and metrics endpoints if needed.

## Session and command transport

1. Send an empty `POST /sessions` with `Authorization: Bearer <token>`. It returns `text/event-stream`; use streaming `fetch` because browser `EventSource` cannot send the required POST or authorization header. Do not put credentials in the URL.
2. The first SSE `data` event is `{"type":"session","sessionId":"<uuid>"}`. This transport session ID is distinct from Pi's `server_ready.connectionId` and the UI's local history ID. Keep it in memory only. Subsequent SSE `data` events are JSON Pi frames or server events; comments are keepalives. Decode UTF-8 incrementally: HTTP chunks need not align with lines, Unicode characters, or events.
3. Wait for `{"type":"server_ready","protocolVersion":1,"connectionId":"..."}` before ordinary commands. An extension dialog may arrive earlier and must still be answerable.
4. Send an authenticated `POST /sessions/{sessionId}/commands` with `Content-Type: application/json` and a JSON object. The backend returns HTTP 202 after delivery for validation; this is **not** a Pi acknowledgement or successful execution. Pi responses and validation errors arrive on the event stream and can arrive before the POST completes. Serialize requests when ordering matters.
5. Closing or losing the stream destroys the Pi session and invalidates its ID. There is no replay or resume. An explicit reconnect starts a fresh session; local transcript history is not available to the new agent. A proxy or network failure can interrupt a running tool, but side effects may already have occurred.

Requests and responses require the same browser origin as the stream. Authentication failures, disallowed origin/CORS, bad content type, absent session and oversized body are reported by HTTP status where the browser can see it. A CORS failure can instead appear as a generic network error. A failed or timed-out POST can have an unknown outcome; never automatically resend it. Ground Control stops the session after command delivery failure, and marks commands that were never dispatched as not sent. Individual incoming events are limited to 16 MiB by the client.

## Commands and replies

The server strictly validates keys. Each command may carry an ID of 1–128 characters; Ground Control generates one per command and correlates Pi `response` frames by ID. Message and dialog strings are limited to 131,072 JavaScript UTF-16 code units. The complete JSON UTF-8 body must also fit `MAX_MESSAGE_BYTES`, default 131,072 bytes; count it with `TextEncoder`.

| Command | Example | Behavior |
|---|---|---|
| `prompt` | `{"type":"prompt","id":"p1","message":"Hello"}` | Submit text. Pi also allows `streamingBehavior` of `steer` or `followUp` during a run. |
| `steer` | `{"type":"steer","id":"s1","message":"Focus on tests"}` | Steer a running agent. |
| `follow_up` | `{"type":"follow_up","id":"f1","message":"Then summarize"}` | Queue work after current activity. |
| `abort` | `{"type":"abort","id":"a1"}` | Request cancellation; wait for settlement. |
| `get_state` | `{"type":"get_state","id":"g1"}` | Inspect Pi state. |
| `new_session` | `{"type":"new_session","id":"n1"}` | Reset Pi within the live stream. |

Ground Control intentionally uses only `prompt`, `abort`, and `new_session` in its UI. Images, client-selected paths, model changes, direct shell commands and other RPC commands are rejected. Pi replies asynchronously, for example:

```json
{"type":"response","command":"prompt","id":"p1","success":true,"data":{"disposition":"started"}}
```

A successful prompt disposition may be `started`, `queued`, or `handled`. A handled prompt need not start a run; a started or queued run is not complete until `agent_settled`. `agent_end` alone does not establish idleness. For `new_session`, do not clear history until a successful response with `data.cancelled === false`; an extension can cancel the reset. A normal command timeout has an unknown outcome; keep listening for a late response or disconnect, rather than replaying.

`{"type":"server_error","code":"INVALID_COMMAND"}` has no command ID. Do not blame an arbitrary pending request. `PI_UNAVAILABLE`, `TOOL_TIMEOUT`, and `IDLE_TIMEOUT` may precede stream closure; error events may be lost on disconnect.

## Rendering and extension UI

Process `agent_start`, `agent_end`, `agent_settled`, `message_start`, `message_update`, and `message_end` independently of command response ordering. A run can contain multiple messages and tools. Append `text_delta` to the text block identified by `contentIndex`; replace it with `text_end.content` and the final `message_end` content rather than appending twice. A final `stopReason` of `error` or `aborted` is a failure or cancellation even if prompt acceptance succeeded. Correlate tool activity by `toolCallId`; tool arguments and results can be sensitive. Ignore unknown event types and fields. Ground Control does not display or persist thinking blocks or tool data.

`extension_ui_request` can arrive before readiness. For `select`, reply with one offered `value`; for `confirm`, use a boolean `confirmed`; for `input` or `editor`, use a string `value`; any dialog may be cancelled with `cancelled: true`. Send exactly one of these fields with the original ID as `extension_ui_response`. One-way notifications do not need a reply. Disable duplicate submissions while delivery is pending, honor positive timeouts, and do not send expired or uncertain replies again. A dialog reply does not have a normal correlated Pi response.

## Example and verification

Run `npm run example` and `npm run dev -- --host 127.0.0.1 --port 5173 --strictPort`; connect to `http://127.0.0.1:8787/` with `local-example-token`. The loopback demo streams deterministic responses and supports `/demo-dialog`, abort, and reset; it is not an AI backend. Run `npm test` and `npm run build` before publishing. See the [README](./README.md) for deployment, security, and configuration details.
