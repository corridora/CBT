-- Fence retries while deleting an outbox source from R2.
ALTER TABLE upload_forward_deliveries ADD COLUMN archive_delete_started_at INTEGER;
CREATE INDEX upload_forward_retained_archive
  ON upload_forward_deliveries(archive_key) WHERE archive_deleted_at IS NULL;
