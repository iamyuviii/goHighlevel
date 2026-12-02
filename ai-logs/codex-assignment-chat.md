# Explain the assignment and requirements

## User

explain me this assigment and dos of it 


## Codex

I’ll look in the workspace for the assignment, then break down what it asks you to do and what you need to submit.

## Codex

## What the assignment asks you to build

Build **Switchboard**, a shared inbox for human customer support agents. Think of two businesses, Acme and Globex, using the same app. An Acme agent can read and reply to Acme’s customers, and Globex’s conversations stay private.

**Pigeon** is the simulated messaging provider. A customer sends a message, Pigeon calls your backend, and the message appears in the React inbox. When an agent replies, your backend sends the reply through Pigeon and updates its status in the inbox. The mock identity provider handles sign-in. Your job is to build the backend and the agent-facing React app. [Assignment brief](/D:/Highlevel/BRIEF.md)

## What to do, in order

1. **Get one message in and one reply out.** Store incoming messages, avoid duplicates, and display them in order. Save replies before acknowledging them, and reuse the same idempotency key on retries so Pigeon sends each reply once. Run `npm run check` early.
2. **Make the inbox usable.** Add sign-in through the mock provider, enforce workspace membership on the server, and let agents browse conversations, reply, claim, close, and reopen them. If two agents claim the same conversation at once, only one should win.
3. **Make updates live and recoverable.** Use WebSockets for new messages, delivery status, and assignments. When a browser reconnects, send the events it missed. Accepted replies should also survive a server crash, and another server instance should finish pending work if one goes down.
4. **Keep the grader contract exact.** Honor `PORT` and the environment settings, keep `switchboard.json` runnable from a clean clone, and follow the required webhook, grader, login, and WebSocket contracts. The recommended check order is **1 → 5 → 2 → 3**. Level 4 is graded separately against the written rules. [Setup guide](/D:/Highlevel/START_HERE.md) · [Pigeon rules](/D:/Highlevel/PIGEON.md) · [Grader contract](/D:/Highlevel/BRIEF.md)

Encrypted private notes and Elasticsearch search are reviewed extras. If you attempt encrypted notes, include `PROTOCOL.md` explaining the keys, what the server stores, and three attacks the design does not prevent. Paybox billing is a separate bonus.

## Where this workspace stands

The saved `CHECK_REPORT.json` shows **75/75 across the four locally runnable levels**. That’s the result recorded in the workspace. Level 4 and the manual review are separate. `DECISIONS.md` records that Elasticsearch search and Paybox billing were left out. [Saved check report](/D:/Highlevel/CHECK_REPORT.json) · [Decisions](/D:/Highlevel/DECISIONS.md)

## What to submit

- **While building**, keep your own GitHub repository private and commit at least every 15 minutes.
- **At 1:50**, stop building and stop your dev server before running `npm run check:full`. **The check deletes application data.** Commit the generated `CHECK_REPORT.json`. If time is short, the submission guide allows `npm run check` instead, with an explanation in `DECISIONS.md`.
- **Before pushing**, include the code and history, clean-clone instructions in `README.md`, `switchboard.json`, `DECISIONS.md`, the check report, and unedited AI transcripts in `ai-logs/`. Include `PROTOCOL.md` if you attempted encrypted notes. Keep `.env` and `node_modules` out.
- **Before the two-hour deadline**, push your final commit, make the repository public, and send the form with your name, application email, repository URL, exact commit SHA, and AI tools used. Keep the repository public and unchanged for 14 days. [Submission guide](/D:/Highlevel/SUBMISSION.md)

## User

Does `switchboard.json` cleanly install and start the app from a fresh clone, a


## Codex

I’ll check the commands in `switchboard.json` and verify what I can from a clean copy of the committed files.

## User

How should conversations and messages be keyed in MongoDB so that a contact is scoped per workspace


## Codex

## MongoDB keys for workspace-scoped contacts

Key each conversation by **`(workspaceId, contactKey)`** and enforce that pair with a unique index. For phone contacts, use a consistent format such as E.164. The same phone number can then have one conversation in Acme and a separate conversation in Globex.

```javascript
db.conversations.createIndex(
  { workspaceId: 1, contactKey: 1 },
  { unique: true }
)

db.messages.createIndex(
  { workspaceId: 1, conversationId: 1, occurredAt: 1, _id: 1 }
)
```

Give each message its own `_id` and store both `workspaceId` and `conversationId` on it. Use the second index to load a conversation’s messages oldest first, with `_id` as a stable tie-breaker. Add separate unique indexes on **`(workspaceId, providerMessageId)`** for inbound messages and **`(workspaceId, clientRef)`** for outbound replies. Make each index partial so it only applies to documents with the corresponding identifier. That lets MongoDB enforce deduplication even when two requests arrive at once.

For every read or write, verify that the signed-in agent belongs to the requested workspace, then include `workspaceId` in the query. For example, opening a conversation by ID should filter by `{ _id: conversationId, workspaceId }`. The current implementation uses Redis for the inbox, so this is the equivalent MongoDB design. [Current storage decisions](/D:/Highlevel/DECISIONS.md)

## Fresh-clone startup check

**Fresh-clone startup is still unverified.** The clone attempt failed because Git’s shell was blocked in this Windows environment. My command then continued in the existing checkout, where npm hit a Windows symlink permission error. The saved **75/75** report records a successful grader run, but it doesn’t establish that the exact `switchboard.json` install and start commands work from a fresh clone. [Startup manifest](/D:/Highlevel/switchboard.json) · [Saved grader report](/D:/Highlevel/CHECK_REPORT.json)

## User

ok and can you explain me the inistal webhook part

## Codex

I’ll check the Pigeon contract and the webhook handler so I can walk you through what happens when the first message arrives.

## Codex

A **webhook** is how Pigeon tells your backend that something happened. When a customer sends “Hi,” Pigeon makes an HTTP `POST` to your server at **`/webhooks/pigeon`**. Your React app gets the update from your server over a WebSocket.

### What happens when the first message arrives

1. **Verify it came from Pigeon.** The request includes a timestamp and a signature in `x-pigeon-signature`. Your server recomputes the signature using the shared secret and the **exact raw request body**. Even changing whitespace before verifying can break the signature. Return `401` if the signature is missing or invalid, or if it’s more than five minutes old.
2. **Read the event.** Once the signature passes, parse the JSON. A `message.inbound` event contains the workspace, the sender’s phone number, the message ID, the text, and `occurred_at`. If the signed body can’t be parsed, return `400`.
3. **Save it under the right business and contact.** For example, a message from `+14155550101` in `ws_acme` goes into that workspace’s conversation for that phone number. If Pigeon retries the same message, keep one copy. Display messages by `occurred_at` because they can arrive out of order.
4. **Acknowledge it after saving.** Return `2xx` within five seconds once the message is safely stored or you’ve confirmed it was already stored. If Pigeon doesn’t get that acknowledgement, it retries. The dashboard can then show the new message through the WebSocket update. [Pigeon contract](/D:/Highlevel/PIGEON.md) · [Webhook handler](/D:/Highlevel/scaffold/server/src/index.ts:34)

The first thing to test is simple. With the services and app running, use **`npm run inbound`** to simulate a customer message. You should see one new message in the correct workspace’s inbox. Once that path works, the same webhook endpoint also handles `message.status` events, which update replies your agents already sent. [Local development commands](/D:/Highlevel/START_HERE.md)

## User

ok you start building i will verify each file changes after you done and then wego next 


## User

exoprt his chat so that i can past in the ai log


## Codex

I’ll look for an export option for this chat so you can add the transcript to `ai-logs/`.

