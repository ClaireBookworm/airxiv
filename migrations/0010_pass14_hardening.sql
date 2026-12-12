-- AI-RXIV Migration 0010: Pass-14 Non-Reusable Reclaim Obligation Tokens

-- Replace reusable integer rev matching with a fresh random non-reusable token per insert/update
-- so deleting and recreating a reclaim row for the same r2_key can never collide with a stale worker!
ALTER TABLE r2_reclaims ADD COLUMN token TEXT NOT NULL DEFAULT '';
UPDATE r2_reclaims SET token = 'legacy_' || hex(randomblob(8)) WHERE token = '';

-- Recreate draft-deletion trigger so trigger-enqueued reclaims also receive a unique random token!
DROP TRIGGER IF EXISTS submissions_ad_reclaim;
CREATE TRIGGER submissions_ad_reclaim
AFTER DELETE ON submissions
WHEN old.status IN ('draft', 'files_uploaded')
BEGIN
  INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
  SELECT old.pdf_r2_key, old.user_id, old.pdf_size_bytes, 0, 'trig_' || hex(randomblob(10))
  WHERE old.pdf_r2_key IS NOT NULL AND old.pdf_r2_key != ''
  ON CONFLICT(r2_key) DO UPDATE SET
    user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
    bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
    token = excluded.token,
    rev = r2_reclaims.rev + 1;

  INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
  SELECT old.src_r2_key, old.user_id, old.src_size_bytes, 0, 'trig_' || hex(randomblob(10))
  WHERE old.src_r2_key IS NOT NULL AND old.src_r2_key != ''
  ON CONFLICT(r2_key) DO UPDATE SET
    user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
    bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
    token = excluded.token,
    rev = r2_reclaims.rev + 1;
END;
