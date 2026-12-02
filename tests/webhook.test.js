const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { test } = require('node:test');

try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const base = 'http://localhost:' + (process.env.PORT || '4000');
const secret = process.env.PIGEON_WEBHOOK_SECRET || 'whsec_pigeon_dev';
const futureEvent = JSON.stringify({ type: 'message.future', workspace: 'ws_acme' });

async function webhook(body, { signedBody = body, age = 0, signed = true } = {}) {
  const timestamp = Math.floor(Date.now() / 1000) - age;
  const headers = { 'content-type': 'application/json' };
  if (signed) {
    const mac = createHmac('sha256', secret).update(timestamp + '.' + signedBody).digest('hex');
    headers['x-pigeon-signature'] = 't=' + timestamp + ',v1=' + mac;
  }
  const result = await fetch(base + '/webhooks/pigeon', {
    method: 'POST', headers, body, signal: AbortSignal.timeout(5000),
  });
  return result.status;
}

test('Pigeon signatures authenticate the raw body and enforce freshness', async () => {
  assert.equal(await webhook(futureEvent, { signed: false }), 401);
  assert.equal(await webhook(futureEvent + ' ', { signedBody: futureEvent }), 401);
  assert.equal(await webhook(futureEvent, { age: 301 }), 401);
  assert.equal(await webhook(futureEvent, { age: 295 }), 204);
});

test('Pigeon webhook answers malformed and unrecognized events as documented', async () => {
  assert.equal(await webhook('{'), 400);
  assert.equal(await webhook(futureEvent), 204);
  assert.equal(await webhook(JSON.stringify({ workspace: 'unknown-workspace', type: 'message.inbound' })), 204);
  assert.equal(await webhook(JSON.stringify({
    workspace: 'ws_acme', type: 'message.status', data: { client_ref: 'unused-test-reference', status: 'sent' },
  })), 204);
});

test('Grader reset rejects callers without the grader token', async () => {
  const result = await fetch(base + '/__grader/reset', { method: 'POST', signal: AbortSignal.timeout(5000) });
  assert.equal(result.status, 401);
});
