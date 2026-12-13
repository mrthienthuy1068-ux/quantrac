-- Both collectors use the same SQLite file. Reserve a single notification
-- without holding the database lock during SMTP. A crashed sender expires.
INSERT INTO collector_state (key, value)
WITH destination AS (SELECT ? AS state_key),
delivery AS (
    SELECT state_key,
           COALESCE(json_extract(value, '$.sent'), 'ok') AS sent,
           COALESCE(json_extract(value, '$.busy_until'), 0) AS busy_until
    FROM destination LEFT JOIN collector_state ON key = state_key
),
latest AS (
    SELECT id, status FROM runs
    WHERE source = ? AND status IN ('ok', 'error')
    ORDER BY id DESC LIMIT 1
)
SELECT state_key, json_object('sent', sent, 'run_id', id, 'busy_until', strftime('%s','now') + 120)
FROM delivery CROSS JOIN latest
WHERE status <> sent AND busy_until <= CAST(strftime('%s','now') AS INTEGER)
ON CONFLICT(key) DO UPDATE SET value = excluded.value
RETURNING value;
