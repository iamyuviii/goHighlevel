# Decisions

- The inbox, outbox, workspace event history, and sessions all use Redis. A Lua mutation commits the business change and its corresponding replay event in one operation. The Compose setup enables append-only persistence with synchronous writes. It assumes one durable Redis primary.
- A queued reply remains in Redis until Pigeon accepts it or a callback confirms its status. Workers hold an expiring workspace lease, pace sends across copies, and share the provider's cooldown. A retry uses the original provider idempotency key. A terminal delivery state wins over an older `sent` callback.
- WebSocket connections read the same sequenced workspace event history in order for both replay and live updates. The history is retained for the lifetime of the workspace. Polling Redis per socket works at assessment scale and would need a different fan-out strategy at higher concurrency.
- Workspace members can read, reply, close, and reopen conversations. Claiming is exclusive and repeatable by the same agent. Conversations remain closed until a member explicitly reopens them.
- The inbox uses offset pagination. A message that moves a conversation between pages during a fetch can require a later refresh. The app refreshes on WebSocket updates and reconnect.
- Elasticsearch search and Paybox billing were left out to prioritize the inbox and reliability contract.
