DROP TRIGGER shared_image_note_limit_insert;
DROP TRIGGER shared_image_note_limit_update;

CREATE TRIGGER shared_image_note_limit_insert BEFORE INSERT ON shared_notes
WHEN NEW.deleted = 0 AND NEW.images <> '[]' AND json_extract(NEW.images, '$[0]') NOT LIKE 'copynotes-video:%'
  AND NOT EXISTS(SELECT 1 FROM shared_notes WHERE room_id = NEW.room_id AND id = NEW.id)
  AND (SELECT COUNT(*) FROM shared_notes WHERE room_id = NEW.room_id
    AND COALESCE(category_id, 'other') = COALESCE(NEW.category_id, 'other')
    AND deleted = 0 AND images <> '[]' AND json_extract(images, '$[0]') NOT LIKE 'copynotes-video:%') >= 5
BEGIN SELECT RAISE(ABORT, 'image_note_limit'); END;

CREATE TRIGGER shared_image_note_limit_update BEFORE UPDATE OF images, deleted, category_id ON shared_notes
WHEN NEW.deleted = 0 AND NEW.images <> '[]' AND json_extract(NEW.images, '$[0]') NOT LIKE 'copynotes-video:%'
  AND (OLD.deleted = 1 OR OLD.images = '[]' OR json_extract(OLD.images, '$[0]') LIKE 'copynotes-video:%'
    OR COALESCE(OLD.category_id, 'other') <> COALESCE(NEW.category_id, 'other'))
  AND NOT (COALESCE(NEW.category_id, 'other') = 'other' AND COALESCE(OLD.category_id, 'other') <> 'other'
    AND NOT EXISTS(SELECT 1 FROM shared_categories sc, json_each(sc.categories) item
      WHERE sc.room_id = NEW.room_id AND json_extract(item.value, '$.id') = OLD.category_id))
  AND (SELECT COUNT(*) FROM shared_notes WHERE room_id = NEW.room_id AND id <> NEW.id
    AND COALESCE(category_id, 'other') = COALESCE(NEW.category_id, 'other')
    AND deleted = 0 AND images <> '[]' AND json_extract(images, '$[0]') NOT LIKE 'copynotes-video:%') >= 5
BEGIN SELECT RAISE(ABORT, 'image_note_limit'); END;
