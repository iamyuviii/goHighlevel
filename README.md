# Switchboard

Switchboard is a shared, real-time inbox for support teams. The included Pigeon simulator generates customer messages. The included identity provider supplies test users for Acme and Globex.

## Run locally

Use Node.js 22 and Docker Compose. From a clean clone, run:

```sh
npm run scaffold:install
npm run up
```

In two terminals, run `npm run scaffold:server` and `npm run scaffold:web`. Open [the inbox](http://localhost:5173), choose **Sign in**, and select a mock user. Ben belongs to Acme, Dev belongs to Globex, and Eli can switch between both workspaces. Run `npm run inbound` to generate a message immediately.

Configuration defaults match the local simulators. Copy `.env.example` to `.env` to override them. The Vite proxy targets the backend port in `PORT` when supplied to the frontend environment. The configured callback and web origin should use the same browser hostname because the session cookie is host-only.

Redis stores conversations, messages, the reply queue, workspace event history, and sessions. The supplied Compose service uses a persistent volume and synchronous append-only logging. An externally supplied Redis needs equivalent persistence for durable acknowledgements. MongoDB is available from the supplied stack.

Use **Private notes** inside a conversation to enter the team's note key or generate one. Share the key with workspace teammates through a secure channel. See [PROTOCOL.md](PROTOCOL.md) for storage and key handling.

## Verify

```sh
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/web run typecheck
npm --prefix scaffold/web run build
```

Stop the development server before running `npm run check` or `npm run check:full`. The grader resets test data, starts its own server instances, and expects a POSIX shell and process groups. On Windows, use WSL or run it inside Linux Docker. The full check writes `CHECK_REPORT.json`.

With the development server running, `npm run test:contract` checks raw-body signatures, replay rejection, webhook response codes, and protection of the grader reset route.
