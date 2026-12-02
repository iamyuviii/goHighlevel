import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { PrivateNotes } from './PrivateNotes';
import './styles.css';

type User = { sub: string; name: string; workspaces: { id: string; role: string }[] };
type Conversation = { contact: string; assignee: string | null; closed: boolean; activity: number };
type Message = { id: string; text: string; at: number; direction: 'inbound' | 'outbound'; status?: string };
type Page = { conversations: Conversation[]; next: number | null };
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const date = (at: number) => new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' });
const workspaceName = (id: string) => ({ ws_acme: 'Acme', ws_globex: 'Globex' }[id] ?? id);

class RequestError extends Error {
  constructor(readonly status: number) { super(`Request failed (${status})`); }
}

function request<T>(path: string, body: undefined, signal: AbortSignal): Promise<T>;
function request(path: string, body: object): Promise<void>;
async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T | undefined> {
  const res = await fetch(path, {
    signal,
    ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new RequestError(res.status);
  return res.headers.get('content-type')?.includes('application/json') ? await res.json() : undefined;
}

export function App() {
  const [user, setUser] = useState<User | null>();
  const [error, setError] = useState('');
  const [workspace, setWorkspace] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    request<User>('/api/me', undefined, controller.signal).then((identity) => {
      setUser(identity);
      setWorkspace(identity.workspaces[0]?.id ?? '');
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) setUser(null);
      else setError('The inbox service could not be reached.');
    });
    return () => controller.abort();
  }, []);

  if (!user) return (
    <main className="login">
      <section className="login-card">
        <Brand />
        <h1>Team inbox</h1>
        <p>{error || (user === undefined ? 'Connecting to Switchboard…' : 'Sign in to read and reply to customer messages.')}</p>
        {user === null && <a className="primary" href="/auth/login">Sign in</a>}
        {error && <button className="primary" onClick={() => location.reload()}>Try again</button>}
      </section>
    </main>
  );

  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <label htmlFor="workspace">Workspace</label>
        <select id="workspace" value={workspace} onChange={(event) => setWorkspace(event.target.value)}>
          {user.workspaces.map(({ id }) => <option key={id} value={id}>{workspaceName(id)}</option>)}
        </select>
        <div className="navigation" aria-current="page">Inbox</div>
        <div className="profile">
          <div className="avatar">{user.name.slice(0, 1)}</div>
          <div><strong>{user.name}</strong><small>{user.workspaces.find(({ id }) => id === workspace)?.role}</small></div>
          <button className="signout" onClick={() => {
            void request('/auth/logout', {}).then(() => setUser(null)).catch(() => setError('Could not sign out.'));
          }}>Sign out</button>
          {error && <small role="alert">{error}</small>}
        </div>
      </aside>
      {workspace ? <Inbox key={workspace} workspace={workspace} user={user} onExpired={() => setUser(null)} />
        : <main className="empty">Your account has no inbox workspaces.</main>}
    </div>
  );
}

function Brand() {
  return <div className="brand"><span className="brand-mark" aria-hidden="true">S</span>Switchboard</div>;
}

function Inbox({ workspace, user, onExpired }: { workspace: string; user: User; onExpired: () => void }) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [limit, setLimit] = useState(1);
  const [contact, setContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [revision, setRevision] = useState(0);
  const [online, setOnline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [threadLoaded, setThreadLoaded] = useState(false);
  const [error, setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const cursor = useRef<number | null>(null);
  const [draft, setDraft] = useState('');
  const attempt = useRef<{ text: string; ref: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const query = `?workspace=${encodeURIComponent(workspace)}`;
  const thread = contact ? '/api/conversations/' + encodeURIComponent(contact) : '';
  const selected = conversations.find((row) => row.contact === contact);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let stopped = false;
    const open = () => {
      const url = new URL('/ws' + query, location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      if (cursor.current !== null) url.searchParams.set('after', String(cursor.current));
      socket = new WebSocket(url);
      socket.onopen = () => { if (!stopped) { setOnline(true); refresh(); } };
      socket.onmessage = (event) => {
        if (stopped) return;
        cursor.current = JSON.parse(event.data).seq;
        refresh();
      };
      socket.onclose = () => {
        if (stopped) return;
        setOnline(false);
        retry = setTimeout(open, 1200);
      };
    };
    open();
    return () => { stopped = true; clearTimeout(retry); socket.close(); };
  }, [query, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingMore(true);
    void (async () => {
      const rows = new Map<string, Conversation>();
      let offset: number | null = 0;
      for (let page = 0; page < limit && offset !== null; page += 1) {
        const result: Page = await request('/api/conversations' + query + '&offset=' + offset, undefined, controller.signal);
        for (const row of result.conversations) rows.set(row.contact, row);
        offset = result.next;
      }
      if (controller.signal.aborted) return;
      setConversations([...rows.values()]);
      setNext(offset);
      setLoaded(true);
    })().catch((reason) => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) expired.current();
      else setError('Could not load conversations. Try refreshing the page.');
    }).finally(() => { if (!controller.signal.aborted) setLoadingMore(false); });
    return () => controller.abort();
  }, [query, limit, revision]);

  useEffect(() => {
    if (!thread) return;
    const controller = new AbortController();
    request<Message[]>(thread + '/messages' + query, undefined, controller.signal).then((rows) => {
      if (!controller.signal.aborted) { setMessages(rows); setThreadLoaded(true); }
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) expired.current();
      else setError('Could not load this conversation.');
    });
    return () => controller.abort();
  }, [query, thread, revision]);

  const latest = messages.at(-1)?.id;
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [latest, contact]);

  function choose(value: string) {
    if (busy || contact === value) return;
    setContact(value);
    setMessages([]);
    setThreadLoaded(false);
    setDraft('');
    setError('');
    attempt.current = null;
  }

  async function act(action: string, body: object) {
    setError('');
    setBusy(true);
    try {
      await request(thread + '/' + action + query, body);
      refresh();
      return true;
    } catch (reason) {
      if (reason instanceof RequestError && reason.status === 401) expired.current();
      else if (reason instanceof RequestError && reason.status === 409) {
        setError('Another agent has already claimed this conversation.');
        refresh();
      } else setError('The request could not be confirmed. Try again.');
      return false;
    } finally { setBusy(false); }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    const previous = attempt.current;
    const ref = previous?.text === text ? previous.ref : crypto.randomUUID();
    attempt.current = { text, ref };
    if (await act('reply', { client_ref: ref, text })) {
      setDraft('');
      attempt.current = null;
    }
  }

  return (
    <main className={contact ? 'inbox has-selection' : 'inbox'}>
      <section className="contacts" aria-label="Conversations">
        <header className="inbox-heading"><div><p>{workspaceName(workspace)}</p><h1>Inbox</h1></div>
          <span className={online ? 'connection live' : 'connection'} role="status">{online ? 'Live' : 'Connecting'}</span>
        </header>
        <div className="contact-list">
          {conversations.map((row) => (
            <button className={'contact' + (row.contact === contact ? ' selected' : '')} key={row.contact}
              onClick={() => choose(row.contact)} aria-pressed={row.contact === contact}>
              <span className="avatar" aria-hidden="true">{row.contact.slice(-2)}</span>
              <span className="contact-details"><strong>{row.contact}</strong>
                <small>{row.closed ? 'Closed' : row.assignee === user.sub ? 'Assigned to you' : row.assignee ? 'Assigned' : 'Unassigned'}</small>
              </span>
              <time dateTime={new Date(row.activity).toISOString()}>{date(row.activity)}</time>
            </button>
          ))}
          {loaded && !conversations.length && <p className="list-empty">New customer messages will appear here.</p>}
          {!loaded && !error && <p className="list-empty">Loading conversations…</p>}
          {next !== null && <button className="load-more" disabled={loadingMore} onClick={() => setLimit(limit + 1)}>Load more</button>}
        </div>
      </section>
      <section className="thread" aria-label="Conversation">
        {contact ? <>
          <header className="thread-header">
            <button className="back secondary" disabled={busy} onClick={() => setContact(null)}>Inbox</button>
            <div><h2>{contact}</h2><small>{selected?.closed ? 'Closed conversation' : 'Open conversation'}</small></div>
            <div className="actions">
              {selected && !selected.assignee && <button className="secondary" disabled={busy} onClick={() => void act('claim', {})}>Claim</button>}
              {selected && <button className="secondary" disabled={busy} onClick={() => void act('state', { closed: !selected.closed })}>
                {selected.closed ? 'Reopen' : 'Close conversation'}
              </button>}
            </div>
          </header>
          <div className="messages">
            {!threadLoaded && !error && <p className="muted">Loading messages…</p>}
            {threadLoaded && !messages.length && <p className="muted">No messages yet.</p>}
            {messages.map((message) => (
              <article key={message.direction + message.id} className={'message ' + message.direction}>
                <p>{message.text}</p>
                <footer><time dateTime={new Date(message.at).toISOString()}>{date(message.at)} · {time(message.at)}</time>
                  {message.status && <span className={'delivery ' + message.status}>{message.status}</span>}</footer>
              </article>
            ))}
            <div ref={bottom} />
          </div>
          <PrivateNotes key={contact} workspace={workspace} contact={contact} actor={user.sub} revision={revision} />
          <form className="composer" onSubmit={(event) => void send(event)}>
            {error && <p className="error" role="alert">{error}</p>}
            <label htmlFor="reply">Reply to customer</label>
            <textarea id="reply" placeholder="Write a reply…" rows={3} maxLength={8000} value={draft}
              disabled={busy} onChange={(event) => setDraft(event.target.value)} />
            <button className="primary" type="submit" disabled={!draft.trim() || busy}>{busy ? 'Working…' : 'Send reply'}</button>
          </form>
        </> : <div className="empty">{error ? <p role="alert">{error}</p> : <><h2>Select a conversation</h2><p>Open a thread to read messages and reply.</p></>}</div>}
      </section>
    </main>
  );
}
