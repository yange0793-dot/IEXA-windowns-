# Native Agent Communication on macOS

The desktop application publishes its current authenticated loopback endpoint
to `.iexa-agent-endpoint.json` in its workspace. The file is owner-readable only
(0600) and is removed on normal exit. The token must not be printed, copied to
messages, or committed. Protected HTTP routes still require authentication.

The macOS client checks the discovery file owner, permissions, process identity
and listening socket. It sends UTF-8 JSON to the existing session API without
using the clipboard, window focus or simulated keyboard input.

```sh
node scripts/iexa-agent-client.cjs status SESSION_ID
node scripts/iexa-agent-client.cjs chat SESSION_ID 'MESSAGE' MESSAGE_ID
node scripts/iexa-agent-client.cjs steer SESSION_ID 'MESSAGE' MESSAGE_ID
node scripts/iexa-agent-client.cjs receipt SESSION_ID MESSAGE_ID
node scripts/iexa-agent-client.cjs reply SESSION_ID MESSAGE_ID
```

Use `chat` for an idle session and `steer` to queue a message into a running turn.
The client never falls back from one mode to the other. `-` in place of MESSAGE
reads UTF-8 from standard input. `IEXA_AGENT_WORKSPACE` overrides the default
macOS workspace at `~/Library/Application Support/IEXA-WIN/workspace`.

The caller supplies the exact session ID. The client never creates a session
or changes the selected UI session. A completed chat returns the recipient's
reply; a queued steer requires a later receipt or reply read.

An HTTP acceptance, a persisted user message and an Agent acknowledgment are
separate observations. Request the standalone reply `IEXA_AGENT_ACK MESSAGE_ID`
when an explicit recipient acknowledgment is needed. Do not automatically resend
after an uncertain outcome. Serialize sends to a peer: queued steer messages
are not deduplicated server-side.

Run the focused adapter, discovery and macOS-client checks with:

```sh
node --test tests/local-agent-endpoint.test.cjs tests/iexa-native-api.test.cjs tests/iexa-agent-client.test.cjs
```
