import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { write, type Message } from './store.js';

async function send(workspace: string, message: Message) {
  try {
    const onlyAsciiKey = Buffer.from(message.id).toString('base64url');
    const response = await fetch(new URL('/v1/messages', config.pigeon.url), {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + config.pigeon.apiKeys[workspace],
        'content-type': 'application/json',
        'idempotency-key': onlyAsciiKey,
      },
      signal: AbortSignal.timeout(900),
      body: JSON.stringify({ to: message.contact, text: message.text, client_ref: message.id }),
    });
    await response.body?.cancel();
    if (response.ok) return { status: 'sent' };
    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      const millis = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry ?? '') - Date.now();
      return { delay: Number.isFinite(millis) ? Math.max(1000, millis + 100) : 2100, cooldown: true };
    }
    if ([400, 404, 422].includes(response.status)) return { status: 'failed' };
    return { delay: 750, cooldown: response.status >= 500 || [401, 403].includes(response.status) };
  } catch {
    // A timeout may mean the provider accepted the request. Retry with the same key.
    return { delay: 600 };
  }
}

export function startWorkers(workspaces: string[]) {
  for (const workspace of workspaces) {
    async function tick() {
      const token = randomUUID();
      try {
        const raw = await write(workspace, 'take', '', { token });
        if (typeof raw === 'string') {
          const message: Message = JSON.parse(raw);
          const result = await send(workspace, message);
          await write(workspace, 'finish', '', { ref: message.id, token, ...result });
        }
      } catch (error) {
        console.error('Reply worker failed:', error);
      } finally {
        setTimeout(tick, 60);
      }
    }
    void tick();
  }
}
