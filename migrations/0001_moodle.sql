CREATE TABLE snapshots (
  account TEXT NOT NULL,
  operation TEXT NOT NULL,
  params TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (account, operation, params)
);
CREATE INDEX stale_snapshots ON snapshots(updated);

CREATE TABLE sync_logs (
  account TEXT NOT NULL,
  job TEXT NOT NULL,
  updated INTEGER NOT NULL,
  success INTEGER NOT NULL,
  PRIMARY KEY (account, job)
);

CREATE TABLE course_files (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  course INTEGER NOT NULL,
  version TEXT NOT NULL,
  metadata TEXT NOT NULL,
  indexed INTEGER DEFAULT 0,
  vectors INTEGER DEFAULT 0,
  seen INTEGER NOT NULL
);
CREATE INDEX course_catalog ON course_files(account, course, seen);
CREATE VIRTUAL TABLE materials USING fts5(id UNINDEXED, account UNINDEXED, title, body, tokenize='trigram');
