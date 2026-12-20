# Fo by Wajo — Integration Notes

Fo is Wajo's personal action agent (calls, email, bookings, purchases with
approval). BotArk connects to it through Wajo's **official MCP server**, so Fo
appears as a regular sidebar bot next to the other platforms.

## Endpoint & Auth

| Item | Value |
| :--- | :--- |
| MCP endpoint | `POST https://mcp.api.wajo.ai/fo` (streamable HTTP) |
| Auth | `X-API-Key: wak_…` header |
| Plan required | **OG Fo or higher** — Fo Mini cannot connect to MCP |
| Key source | Wajo web → Settings → Fo MCP |

The key is entered in the New bot flow, verified in the main process against
`list_fo_conversations` before anything is stored, and kept in the encrypted
vault (`internal.fo.<accountId>`). It never returns to the renderer. Traffic
goes through `proxyFetch` with the per-account proxy, fail-closed, like every
other platform.

## Tools Used

The `/fo` profile exposes four tools; BotArk uses all of them:

| Tool | Use in BotArk |
| :--- | :--- |
| `ask_fo` | Send a task/message to Fo |
| `get_fo_reply` | Poll while a turn is `working` |
| `list_fo_conversations` | Key verification on connect; conversation list |
| `get_fo_conversation` | Conversation history |

## Turn Lifecycle

1. Sending a chat message calls `ask_fo`. The returned Fo `conversationId`
   becomes the bot's session id, so follow-ups continue the same Fo thread.
   Starting a new chat forces a fresh Fo conversation.
2. If the turn comes back `working`, BotArk polls `get_fo_reply` (40 s wait
   per call, 15 min deadline) instead of re-sending — re-sending would start
   a second task. The chat shows the working state meanwhile.
3. Stop ends the local wait and ignores any late reply in BotArk. It does
   not cancel a task in Wajo; check Wajo before retrying an external action.
4. A `failed` turn is reported as no-reply, never as not-sent: the task may
   already have been accepted by Fo.

## Scope & Limitations

- Fo approvals for calls, email and purchases stay in Wajo; BotArk only
  relays the task text and the reply.
- Fo bots are excluded from collaboration rooms and mobile sync in this
  first version, like Today.
- Settings → Fo lists connected Fo bots and allows replacing the API key or
  disconnecting without recreating the bot.

## Icon

Wajo publishes no public SVG brand asset on wajo.ai, so
`src/renderer/src/assets/platforms/fo.svg` is a simple redraw of Fo's face
mark (two oval eyes and a smile). Happy to swap in an official asset if Wajo
provides one.
