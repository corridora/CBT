-- Private captures require explicit administrator approval before AI processing.
ALTER TABLE tests ADD COLUMN private_review_approved_at INTEGER;
