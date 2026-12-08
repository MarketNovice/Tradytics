-- APD v3 strict captured-data replay prototype. Not a permission boundary.
-- Run with a bound decision timestamp and feed/symbol parameters.
-- NULL timestamps and inconsistent chronology are excluded.
-- Rank before eligibility filtering to avoid silently resurrecting older versions.
WITH visible AS (
 SELECT v.*, row_number() OVER (
 PARTITION BY feed_type, record_key ORDER BY captured_at DESC, version_id DESC
 ) AS rn
 FROM tid.tid_record_versions v
 WHERE captured_at <= $1::timestamptz
 AND feed_type = $2::text AND symbol = $3::text
)
SELECT version_id, record_key, feed_type, symbol, source_event_at,
 source_as_of, captured_at, payload, payload_hash
FROM visible
WHERE rn = 1 AND source_event_at <= captured_at
 AND source_as_of <= captured_at
ORDER BY record_key, version_id;
