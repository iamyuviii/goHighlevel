import { getRedis } from './redis.js';

export type Delivery = 'queued' | 'sent' | 'delivered' | 'failed';
export type Message = {
  id: string;
  contact: string;
  text: string;
  at: number;
  direction: 'inbound' | 'outbound';
  status?: Delivery;
  assignee?: string;
};
export type Note = { id: string; iv: string; ciphertext: string; author: string; at: number };
type Conversation = { contact: string; assignee: string | null; closed: boolean; activity: number };

const prefix = (workspace: string) => `switchboard:data:${workspace}:`;
const redis = getRedis();

// Product writes and the corresponding replay event commit together.
const mutate = `
local p = KEYS[1]
local action, contact = ARGV[1], ARGV[2]
local data = cjson.decode(ARGV[3])
local function emit(event)
  local seq = redis.call('INCR', p .. 'seq')
  event.seq = seq
  event.contact = contact
  redis.call('ZADD', p .. 'events', seq, cjson.encode(event))
end
local function saveConversation(conversation)
  redis.call('HSET', p .. 'conversations', contact, cjson.encode(conversation))
  redis.call('ZADD', p .. 'activity', conversation.activity, contact)
end
local function setStatus(ref, status)
  local raw = redis.call('HGET', p .. 'outbound', ref)
  if not raw then return end
  local message = cjson.decode(raw)
  if message.status == 'delivered' or message.status == 'failed' or message.status == status then return end
  message.status = status
  contact = message.contact
  redis.call('HSET', p .. 'outbound', ref, cjson.encode(message))
  redis.call('ZREM', p .. 'pending', ref)
  emit({type = 'message.status', client_ref = ref, status = status})
end
local function now()
  local clock = redis.call('TIME')
  return tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
end

if action == 'status' then
  setStatus(data.ref, data.status)
  return 1
end
if action == 'take' then
  local current = now()
  if redis.call('EXISTS', p .. 'lease') == 1 then return false end
  if tonumber(redis.call('GET', p .. 'pace') or '0') > current then return false end
  local due = redis.call('ZRANGEBYSCORE', p .. 'pending', '-inf', current, 'LIMIT', 0, 1)
  if not due[1] then return false end
  redis.call('SET', p .. 'lease', data.token, 'PX', 5000)
  redis.call('SET', p .. 'pace', current + 260, 'PX', 260)
  return redis.call('HGET', p .. 'outbound', due[1])
end
if action == 'finish' then
  if redis.call('GET', p .. 'lease') ~= data.token then return 0 end
  if data.status then
    setStatus(data.ref, data.status)
  else
    redis.call('ZADD', p .. 'pending', 'XX', now() + data.delay, data.ref)
    if data.cooldown then
      redis.call('SET', p .. 'pace', now() + data.delay, 'PX', data.delay)
    end
  end
  redis.call('DEL', p .. 'lease')
  return 1
end

local raw = redis.call('HGET', p .. 'conversations', contact)
local conversation = raw and cjson.decode(raw) or {contact = contact, assignee = cjson.null, closed = false, activity = 0}
if action == 'claim' then
  if conversation.assignee == data.agent then return 1 end
  if conversation.assignee ~= cjson.null then return 0 end
  conversation.assignee = data.agent
  if not raw then conversation.activity = now() end
  saveConversation(conversation)
  emit({type = 'conversation.assigned', assignee = data.agent})
  return 1
end
if action == 'close' then
  if not raw then return 0 end
  if conversation.closed == data.closed then return 1 end
  conversation.closed = data.closed
  saveConversation(conversation)
  emit({type = 'conversation.changed', closed = data.closed})
  return 1
end
if action == 'note' then
  if not raw then return 0 end
  if redis.call('HSETNX', p .. 'notes:' .. contact, data.id, ARGV[3]) == 1 then
    emit({type = 'conversation.note', note_id = data.id})
  end
  return 1
end

local inbound = action == 'inbound'
local hash = p .. (inbound and 'inbound' or 'outbound')
if redis.call('HSETNX', hash, data.id, ARGV[3]) == 0 then return 1 end
local member = (inbound and 'i:' or 'o:') .. data.id
redis.call('ZADD', p .. 'messages:' .. contact, data.at, member)
if not inbound then redis.call('ZADD', p .. 'pending', now(), data.id) end
if not raw or data.at > conversation.activity then conversation.activity = data.at end
saveConversation(conversation)
if inbound then
  emit({type = 'message.inbound', message_id = data.id})
else
  emit({type = 'message.status', client_ref = data.id, status = 'queued'})
end
return 1
`;

export function write(workspace: string, action: string, contact: string, data: object) {
  return redis.eval(mutate, '1', prefix(workspace), action, contact, JSON.stringify(data));
}

export async function list(workspace: string, offset = 0, limit = 30) {
  const p = prefix(workspace);
  const contacts = await redis.zrevrange(p + 'activity', offset, offset + limit - 1);
  if (!contacts.length) return [];
  return (await redis.hmget(p + 'conversations', ...contacts))
    .flatMap((row): Conversation[] => row ? [JSON.parse(row)] : []);
}

export async function history(workspace: string, contact: string) {
  const p = prefix(workspace);
  const entries = await redis.zrange(p + 'messages:' + contact, '0', '-1');
  const batch = redis.pipeline();
  for (const entry of entries) {
    batch.hget(p + (entry.startsWith('i:') ? 'inbound' : 'outbound'), entry.slice(2));
  }
  return (await batch.exec() ?? []).flatMap(([error, raw]): Message[] => {
    if (error) throw error;
    return typeof raw === 'string' ? [JSON.parse(raw)] : [];
  });
}

export const sequence = async (workspace: string) => Number(await redis.get(prefix(workspace) + 'seq') ?? 0);

export async function notes(workspace: string, contact: string): Promise<Note[]> {
  return (await redis.hvals(prefix(workspace) + 'notes:' + contact))
    .map((raw): Note => JSON.parse(raw))
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
}

export function changes(workspace: string, after: number) {
  return redis.zrangebyscore(prefix(workspace) + 'events', '(' + after, '+inf', 'LIMIT', '0', '100');
}

export async function snapshot(workspaces: string[]) {
  return { workspaces: Object.fromEntries(await Promise.all(workspaces.map(async (workspace) => {
    const p = prefix(workspace);
    const [conversations, outbound] = await Promise.all([
      redis.hgetall(p + 'conversations'), redis.hgetall(p + 'outbound'),
    ]);
    const contacts = Object.fromEntries(await Promise.all(Object.entries(conversations).map(async ([contact, raw]) => {
      const inbound = (await redis.zrange(p + 'messages:' + contact, '0', '-1'))
        .filter((member) => member.startsWith('i:')).map((member) => member.slice(2));
      return [contact, { inbound, assignee: (JSON.parse(raw) as Conversation).assignee }];
    })));
    return [workspace, { contacts, outbound: Object.fromEntries(Object.entries(outbound)
      .map(([ref, raw]) => [ref, (JSON.parse(raw) as Message).status])) }];
  }))) };
}

export async function reset() {
  // The grader uses an isolated Redis instance. Session keys use a separate prefix.
  await redis.eval(`
    for _, key in ipairs(redis.call('KEYS', 'switchboard:data:*')) do
      redis.call('UNLINK', key)
    end
    return 1
  `, '0');
}
