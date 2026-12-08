ALTER TABLE shared_notes ADD COLUMN category_id TEXT;

CREATE TABLE shared_categories (
  room_id TEXT PRIMARY KEY,
  categories TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  mutation_id TEXT NOT NULL
);
