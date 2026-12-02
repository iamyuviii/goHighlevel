# Private notes protocol

Agents share a randomly generated 256-bit workspace secret through a trusted channel. The inbox uses HKDF-SHA-256 with the workspace identifier as salt and `switchboard-note-v1` as context. The derived AES-256-GCM key is non-exportable and lives in browser memory. Lock notes, open another conversation, or reload to clear the in-memory key. Save the workspace secret securely to open existing notes later.

Each note uses a fresh random 96-bit nonce. The workspace ID, contact, note ID, author ID, and protocol version are authenticated as additional data. The API takes the author ID from the logged-in session. Redis stores ciphertext, nonce, note ID, author ID, and timestamp. The key and plaintext stay in the browser. The workspace event history records that a note changed.

The scheme does not stop these attacks:

1. An attacker who replaces the client JavaScript or compromises the agent's device can capture the secret and plaintext.
2. Current or former agents who have the secret and obtain the ciphertext can read it. Key rotation, revocation, and forward secrecy are outside this implementation.
3. A server can drop, delay, or reorder notes and see their authors, timestamps, and approximate lengths.
