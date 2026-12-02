import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import express, { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { auth, session, type User } from './auth.js';
import { config } from './config.js';
import { getRedis } from './redis.js';
import { changes, history, list, notes, reset, sequence, snapshot, write } from './store.js';
import { startWorkers } from './worker.js';

const app = express();
app.disable('x-powered-by');
const redis = getRedis();
const workspaces = Object.keys(config.pigeon.apiKeys);
const browserOrigins = new Set([new URL(config.webOrigin).origin, new URL(config.oidc.redirectUri).origin]);
const known = (value: unknown): value is string => typeof value === 'string' && Object.hasOwn(config.pigeon.apiKeys, value);
const string = (value: unknown, limit = 200): value is string =>
  typeof value === 'string' && value.length <= limit && value.trim().length > 0;

const route = (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void handler(req, res).catch(next); };

function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

app.get('/healthz', route(async (_req, res) => {
  await redis.ping();
  res.json({ ok: true });
}));

app.post('/webhooks/pigeon', express.raw({ type: () => true, limit: '256kb', inflate: false }), route(async (req, res) => {
  const signature = req.get('x-pigeon-signature')?.match(/^t=(\d{1,15}),v1=([a-f0-9]{64})$/i);
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!signature || Math.abs(Math.floor(Date.now() / 1000) - Number(signature[1])) > 300) return res.sendStatus(401);
  const expected = createHmac('sha256', config.pigeon.webhookSecret).update(signature[1] + '.').update(body).digest('hex');
  if (!equal(expected, signature[2].toLowerCase())) return res.sendStatus(401);
  let event;
  try { event = JSON.parse(body.toString()); }
  catch { return res.sendStatus(400); }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return res.sendStatus(400);
  if (!known(event.workspace)) return res.sendStatus(204);
  if (event.type === 'message.inbound') {
    const data = event.data;
    const at = Date.parse(event.occurred_at);
    if (!data || !string(data.message_id) || !string(data.from) || typeof data.text !== 'string' || !Number.isFinite(at)) {
      return res.sendStatus(400);
    }
    await write(event.workspace, 'inbound', data.from, {
      id: data.message_id, contact: data.from, text: data.text, at, direction: 'inbound',
    });
  }
  if (event.type === 'message.status') {
    const data = event.data;
    if (data && string(data.client_ref) && ['sent', 'delivered', 'failed'].includes(data.status)) {
      await write(event.workspace, 'status', '', { ref: data.client_ref, status: data.status });
    }
  }
  return res.sendStatus(204);
}));

const checkOrigin: RequestHandler = (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || !req.headers.origin || browserOrigins.has(req.headers.origin)) {
    return next();
  }
  return res.sendStatus(403);
};
app.use('/auth', checkOrigin, auth);

async function reply(workspace: string, contact: string, text: string, ref: string, agent?: string) {
  await write(workspace, 'reply', contact, {
    id: ref, contact, text, at: Date.now(), direction: 'outbound', status: 'queued', assignee: agent,
  });
}

const grader = Router();
grader.use((req, res, next) => {
  if (!equal(req.get('x-grader-token') ?? '', config.graderToken)) return res.sendStatus(401);
  next();
});
grader.use(express.json());
grader.post('/reset', route(async (_req, res) => { await reset(); res.sendStatus(200); }));
grader.get('/snapshot', route(async (_req, res) => res.json(await snapshot(workspaces))));
grader.post('/reply', route(async (req, res) => {
  const { workspace, contact, text, client_ref: ref } = req.body ?? {};
  if (!known(workspace) || !string(contact) || !string(text, 8000) || !string(ref)) return res.sendStatus(400);
  await reply(workspace, contact, text, ref);
  return res.sendStatus(202);
}));
grader.post('/claim', route(async (req, res) => {
  const { workspace, contact, agent } = req.body ?? {};
  if (!known(workspace) || !string(contact) || !string(agent)) return res.sendStatus(400);
  return res.sendStatus(await write(workspace, 'claim', contact, { agent }) ? 200 : 409);
}));
app.use('/__grader', grader);

const api = Router();
api.use((req, res, next) => {
  void session(req).then((user) => {
    if (!user) return res.sendStatus(401);
    res.locals.user = user;
    next();
  }).catch(next);
});
api.get('/me', (_req, res) => res.json(res.locals.user));
api.use((req, res, next) => {
  const user: User = res.locals.user;
  const workspace = req.query.workspace;
  if (!known(workspace) || !user.workspaces.some((item) => item.id === workspace)) return res.sendStatus(403);
  res.locals.workspace = workspace;
  next();
});
api.use(express.json());
api.get('/conversations', route(async (req, res) => {
  const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) return res.sendStatus(400);
  const page = await list(res.locals.workspace, offset, 31);
  return res.json({ conversations: page.slice(0, 30), next: page.length > 30 ? offset + 30 : null });
}));
api.get('/conversations/:contact/messages', route(async (req, res) => {
  res.json(await history(res.locals.workspace, req.params.contact));
}));
api.post('/conversations/:contact/reply', route(async (req, res) => {
  const { text, client_ref: ref = randomUUID() } = req.body ?? {};
  if (!string(req.params.contact) || !string(text, 8000) || !string(ref)) return res.sendStatus(400);
  await reply(res.locals.workspace, req.params.contact, text, ref, res.locals.user.sub);
  return res.sendStatus(202);
}));
api.post('/conversations/:contact/claim', route(async (req, res) => {
  if (!string(req.params.contact)) return res.sendStatus(400);
  return res.sendStatus(await write(res.locals.workspace, 'claim', req.params.contact, { agent: res.locals.user.sub }) ? 200 : 409);
}));
api.post('/conversations/:contact/state', route(async (req, res) => {
  if (!string(req.params.contact) || typeof req.body?.closed !== 'boolean') return res.sendStatus(400);
  return res.sendStatus(await write(res.locals.workspace, 'close', req.params.contact, { closed: req.body.closed }) ? 200 : 404);
}));
api.get('/conversations/:contact/notes', route(async (req, res) => {
  res.json(await notes(res.locals.workspace, req.params.contact));
}));
api.post('/conversations/:contact/notes', route(async (req, res) => {
  const { id, iv, ciphertext } = req.body ?? {};
  const validEncoding = (value: unknown, limit: number) => string(value, limit) && /^[A-Za-z0-9_-]+$/.test(value);
  if (!string(req.params.contact) || !validEncoding(id, 64) || !validEncoding(iv, 16) || iv.length !== 16
    || !validEncoding(ciphertext, 50_000) || ciphertext.length < 22) return res.sendStatus(400);
  return res.sendStatus(await write(res.locals.workspace, 'note', req.params.contact, {
    id, iv, ciphertext, at: Date.now(), author: res.locals.user.sub,
  }) ? 202 : 404);
}));
app.use('/api', checkOrigin, api);

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
    return res.sendStatus(error.status);
  }
  console.error(error);
  res.sendStatus(503);
};
app.use(handleError);

const server = createServer(app);
const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://switchboard.local');
    const reject = (status: string) => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (url.pathname !== '/ws') return reject('404 Not Found');
    if (req.headers.origin && !browserOrigins.has(req.headers.origin)) {
      return reject('403 Forbidden');
    }
    const user = await session(req);
    if (!user) return reject('401 Unauthorized');
    const workspace = url.searchParams.get('workspace');
    if (!known(workspace) || !user.workspaces.some((item) => item.id === workspace)) return reject('403 Forbidden');
    const after = url.searchParams.get('after');
    let cursor = after === null ? await sequence(workspace) : Number(after);
    if (!Number.isSafeInteger(cursor) || cursor < 0) return reject('400 Bad Request');
    sockets.handleUpgrade(req, socket, head, (ws) => {
      let timer: ReturnType<typeof setTimeout>;
      const expiry = setInterval(() => {
        void session(req).then((current) => {
          if (!current) ws.close(1008, 'Session expired');
        }).catch(() => ws.close(1011));
      }, 30_000);
      async function sendChanges() {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          const frames = await changes(workspace as string, cursor);
          for (const frame of frames) {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (ws.bufferedAmount > 256_000) return ws.close(1013, 'Reconnect to catch up');
            ws.send(frame);
            cursor = JSON.parse(frame).seq;
          }
          timer = setTimeout(sendChanges, frames.length === 100 ? 0 : 150);
        } catch { ws.close(1011); }
      }
      ws.once('close', () => { clearTimeout(timer); clearInterval(expiry); });
      ws.on('error', () => ws.terminate());
      void sendChanges();
    });
  })().catch(() => socket.destroy());
});

redis.on('error', (error) => console.error('Redis:', error.message));
server.listen(config.port, () => {
  startWorkers(workspaces);
  console.log(`Switchboard server listening on port ${config.port}`);
});
