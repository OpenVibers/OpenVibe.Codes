-- phase: expand
-- The Workbench's notes (staff only): what somebody on our staff marked on a page and wrote about it, the pictures (bytes
-- in OpenVibe.Media as private objects, only their ids here), the comments, and who did what. Expand-only: new tables.
CREATE TABLE IF NOT EXISTS workbench_notes (
    id          text COLLATE "C" PRIMARY KEY,
    author      text COLLATE "C" NOT NULL,
    author_name text NOT NULL,
    site        text COLLATE "C" NOT NULL,
    repository  text COLLATE "C",
    url         text NOT NULL,
    title       text NOT NULL,
    note        jsonb NOT NULL,
    places      text[] NOT NULL DEFAULT '{}',
    status      text COLLATE "C" NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'waiting', 'sent', 'working', 'question', 'done')),
    revision    integer NOT NULL DEFAULT 1,
    created_at  bigint NOT NULL,
    updated_at  bigint NOT NULL,
    done_at     bigint
);
CREATE INDEX IF NOT EXISTS workbench_notes_by_time ON workbench_notes (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS workbench_notes_by_site ON workbench_notes (site, updated_at DESC);
CREATE INDEX IF NOT EXISTS workbench_notes_by_author ON workbench_notes (author, updated_at DESC);
CREATE INDEX IF NOT EXISTS workbench_notes_places ON workbench_notes USING gin (places) WHERE status <> 'done';

CREATE TABLE IF NOT EXISTS workbench_pictures (
    id         text COLLATE "C" PRIMARY KEY,
    note_id    text COLLATE "C" NOT NULL REFERENCES workbench_notes (id) ON DELETE CASCADE,
    media_id   text COLLATE "C" NOT NULL,
    owner      text COLLATE "C" NOT NULL,
    name       text NOT NULL,
    mime       text COLLATE "C" NOT NULL,
    bytes      integer NOT NULL,
    created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_pictures_of_note ON workbench_pictures (note_id, created_at);

CREATE TABLE IF NOT EXISTS workbench_comments (
    id          text COLLATE "C" PRIMARY KEY,
    note_id     text COLLATE "C" NOT NULL REFERENCES workbench_notes (id) ON DELETE CASCADE,
    author      text COLLATE "C" NOT NULL,
    author_name text NOT NULL,
    text        text NOT NULL,
    created_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS workbench_comments_of_note ON workbench_comments (note_id, created_at);

-- Who wrote, changed, commented, approved, sent and closed what. It outlives the note.
CREATE TABLE IF NOT EXISTS workbench_log (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at         bigint NOT NULL,
    actor      text COLLATE "C",   -- empty once that account is deleted
    actor_name text NOT NULL,
    note_id    text COLLATE "C",
    what       text COLLATE "C" NOT NULL,
    detail     text
);
CREATE INDEX IF NOT EXISTS workbench_log_of_note ON workbench_log (note_id, id);
