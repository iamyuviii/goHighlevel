import { useEffect, useRef, useState, type FormEvent } from 'react';

type EncryptedNote = { id: string; iv: string; ciphertext: string; author: string; at: number };
type PlainNote = EncryptedNote & { text: string };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (bytes: Uint8Array) => btoa(Array.from(bytes, (value) => String.fromCharCode(value)).join(''))
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = (value: string) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
const associatedData = (workspace: string, contact: string, id: string, author: string) =>
  encoder.encode(JSON.stringify(['switchboard-note-v1', workspace, contact, id, author]));

export function PrivateNotes({ workspace, contact, actor, revision }: {
  workspace: string; contact: string; actor: string; revision: number;
}) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [secret, setSecret] = useState('');
  const [notes, setNotes] = useState<PlainNote[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = useRef<{ text: string; payload: Pick<EncryptedNote, 'id' | 'iv' | 'ciphertext'> } | null>(null);
  const url = '/api/conversations/' + encodeURIComponent(contact) + '/notes?workspace=' + encodeURIComponent(workspace);

  useEffect(() => {
    if (!open || !key) return;
    const controller = new AbortController();
    void (async () => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('Notes unavailable');
      const encrypted: EncryptedNote[] = await response.json();
      const decrypted = await Promise.all(encrypted.map(async (note) => {
        try {
          const plain = await crypto.subtle.decrypt({
            name: 'AES-GCM', iv: decode(note.iv), additionalData: associatedData(workspace, contact, note.id, note.author),
          }, key, decode(note.ciphertext));
          return { ...note, text: decoder.decode(plain) };
        } catch {
          return { ...note, text: 'This note could not be opened with this key.' };
        }
      }));
      if (!controller.signal.aborted) setNotes(decrypted);
    })().catch(() => { if (!controller.signal.aborted) setError('Could not load private notes.'); });
    return () => controller.abort();
  }, [open, key, url, revision, refresh, workspace, contact]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const bytes = decode(secret.trim());
      if (bytes.length !== 32) throw new Error('Invalid key length');
      const workspaceKey = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
      const noteKey = await crypto.subtle.deriveKey({
        name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(workspace), info: encoder.encode('switchboard-note-v1'),
      }, workspaceKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      setSecret('');
      setKey(noteKey);
    } catch { setError('Enter a valid workspace note key.'); }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!key || !text || busy) return;
    setBusy(true);
    setError('');
    try {
      if (pending.current?.text !== text) {
        const id = crypto.randomUUID();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt({
          name: 'AES-GCM', iv, additionalData: associatedData(workspace, contact, id, actor),
        }, key, encoder.encode(text));
        pending.current = { text, payload: { id, iv: encode(iv), ciphertext: encode(new Uint8Array(data)) } };
      }
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pending.current.payload),
      });
      if (!response.ok) throw new Error('Note request failed');
      pending.current = null;
      setDraft('');
      setRefresh((value) => value + 1);
    } catch { setError('Could not confirm the note was saved. Try again.'); }
    finally { setBusy(false); }
  }

  return (
    <section className="private-notes">
      <button className="secondary" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Private notes</button>
      {open && <div className="notes-panel">
        {error && <p className="error" role="alert">{error}</p>}
        {key ? <>
          <div className="notes-list">
            {notes.length ? notes.map((note) => <p key={note.id}>{note.text}<small>{note.author} · {new Date(note.at).toLocaleString()}</small></p>)
              : <p className="muted">No private notes.</p>}
          </div>
          <form onSubmit={(event) => void add(event)}>
            <label htmlFor="note">Add an encrypted note</label>
            <textarea id="note" rows={2} value={draft} maxLength={4000} disabled={busy} onChange={(event) => setDraft(event.target.value)} />
            <button className="secondary" type="submit" disabled={busy || !draft.trim()}>Save note</button>
          </form>
          <button className="secondary" type="button" disabled={busy} onClick={() => {
            setKey(null); setNotes([]); setDraft(''); setError(''); pending.current = null;
          }}>Lock notes</button>
        </> : <form onSubmit={(event) => void unlock(event)}>
          <label htmlFor="note-key">Workspace note key</label>
          <input id="note-key" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" spellCheck={false} />
          <p className="muted">Use the same key as your team. Save a new key before unlocking and share it through a secure channel.</p>
          <div className="actions">
            <button className="secondary" type="button" onClick={() => setSecret(encode(crypto.getRandomValues(new Uint8Array(32))))}>Generate key</button>
            <button className="primary" type="submit" disabled={!secret.trim()}>Unlock</button>
          </div>
        </form>}
      </div>}
    </section>
  );
}
