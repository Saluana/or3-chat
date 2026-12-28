export const schema = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;
PRAGMA secure_delete=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS foreground (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS host_meta (
  id INTEGER PRIMARY KEY CHECK(id=1), host_id TEXT NOT NULL, identity TEXT NOT NULL,
  authorization_generation INTEGER NOT NULL DEFAULT 1, paused INTEGER NOT NULL DEFAULT 0,
  remote_generation INTEGER NOT NULL DEFAULT 1, remote_enabled INTEGER NOT NULL DEFAULT 0,
  instance_enabled INTEGER NOT NULL DEFAULT 0, user_enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS linked_devices (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS linked_nonces (
  device_id TEXT NOT NULL REFERENCES linked_devices(id), nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(device_id,nonce)
);
CREATE TABLE IF NOT EXISTS host_keys (name TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS terminal_question (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, answer INTEGER);
CREATE TABLE IF NOT EXISTS agent_bindings (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(owner_id,id)
);
CREATE TABLE IF NOT EXISTS agent_birds (
  binding_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, bird_id TEXT UNIQUE NOT NULL,
  recipe TEXT NOT NULL, portrait TEXT NOT NULL, poses TEXT,
  FOREIGN KEY(owner_id,binding_id) REFERENCES agent_bindings(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, binding_id TEXT NOT NULL, destination TEXT, payload TEXT NOT NULL,
  pending_summary_text TEXT,
  FOREIGN KEY(owner_id,binding_id) REFERENCES agent_bindings(owner_id,id),
  UNIQUE(owner_id,binding_id,id), UNIQUE(binding_id,destination)
);
CREATE TABLE IF NOT EXISTS delivery_journal (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, binding_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL, authorization_generation INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL,
  FOREIGN KEY(owner_id,binding_id,thread_id) REFERENCES agent_threads(owner_id,binding_id,id),
  UNIQUE(owner_id,idempotency_key), UNIQUE(owner_id,binding_id,thread_id,id)
);
CREATE TABLE IF NOT EXISTS journal_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, binding_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  event_id TEXT NOT NULL, request_id TEXT, payload TEXT NOT NULL,
  FOREIGN KEY(owner_id,binding_id,thread_id) REFERENCES agent_threads(owner_id,binding_id,id),
  FOREIGN KEY(owner_id,binding_id,thread_id,request_id) REFERENCES delivery_journal(owner_id,binding_id,thread_id,id),
  UNIQUE(binding_id,event_id)
);
CREATE TABLE IF NOT EXISTS agent_messages (
  seq INTEGER PRIMARY KEY REFERENCES journal_events(seq), owner_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(thread_id,message_id)
);
CREATE INDEX IF NOT EXISTS transcript ON agent_messages(owner_id,thread_id,seq);
CREATE INDEX IF NOT EXISTS turns_owner_state ON delivery_journal(owner_id,state,thread_id);
CREATE UNIQUE INDEX IF NOT EXISTS media_owner_thread ON agent_threads(owner_id,id);
CREATE TABLE IF NOT EXISTS agent_media (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, payload TEXT NOT NULL,
  FOREIGN KEY(owner_id,thread_id) REFERENCES agent_threads(owner_id,id)
);
CREATE TABLE IF NOT EXISTS channel_dedup (
  binding_id TEXT REFERENCES agent_bindings(id), event_id TEXT NOT NULL, UNIQUE(binding_id,event_id)
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, binding_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  request_id TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL, authorization_generation INTEGER NOT NULL,
  operation_hash TEXT NOT NULL, payload TEXT NOT NULL,
  FOREIGN KEY(owner_id,binding_id,thread_id,request_id) REFERENCES delivery_journal(owner_id,binding_id,thread_id,id)
);
CREATE INDEX IF NOT EXISTS pending ON approvals(status,expires_at);
`;

export const connectorSchema = `
CREATE TABLE IF NOT EXISTS channel_records (
  kind TEXT NOT NULL, binding_id TEXT NOT NULL, lookup TEXT NOT NULL,
  session_key TEXT UNIQUE, pending INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL,
  PRIMARY KEY(kind,binding_id,lookup)
);
CREATE INDEX IF NOT EXISTS channel_pending ON channel_records(pending) WHERE pending=1;
CREATE TABLE IF NOT EXISTS approval_claims (id TEXT PRIMARY KEY REFERENCES approvals(id));
CREATE TABLE IF NOT EXISTS queued_messages (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, files TEXT,
  FOREIGN KEY(owner_id,thread_id) REFERENCES agent_threads(owner_id,id)
);
CREATE INDEX IF NOT EXISTS queued_by_thread ON queued_messages(owner_id,thread_id);
CREATE INDEX IF NOT EXISTS turn_by_state ON delivery_journal(binding_id,state);
CREATE INDEX IF NOT EXISTS turn_events ON journal_events(request_id,seq);
CREATE INDEX IF NOT EXISTS thread_events ON journal_events(thread_id,seq);
`;
