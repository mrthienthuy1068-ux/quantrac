WITH input(payload, mapping) AS (VALUES (?, ?)),
lakes(category, body, metrics) AS (
  SELECT g.key, g.value, json_extract(mapping, '$.' || g.key)
  FROM input, json_each(payload) g WHERE g.key IN ('reservoir', 'irrigation')
),
lake_rows(category, observation, metrics, priority) AS (
  SELECT category, h.value, metrics, 0 FROM lakes, json_each(body, '$.history') h
  UNION ALL
  SELECT category, m.value, metrics, 1 FROM lakes, json_each(body, '$.matrix') m
),
samples(category, remote_id, ts, metric, value, kind, trend, priority) AS (
  SELECT 'kttv', json_extract(r.value,'$.station_id'),
         json_extract(payload,'$.day') || ' ' || cell.key, 'water_level_m', cell.value, cell.type, NULL, 0
  FROM input, json_each(payload,'$.kttv.rows') r, json_each(r.value,'$.values') cell
  WHERE instr(cell.key, '*') = 0 AND NOT (cell.type = 'text' AND instr(cell.value, '*') > 0)
  UNION ALL
  SELECT category, json_extract(observation,'$.reservoir_id'), json_extract(observation,'$.recorded_at'),
         m.key, cell.value, cell.type,
         CASE WHEN category = 'irrigation' AND m.key = 'water_level_m' THEN json_extract(observation,'$.xuthe') END,
         priority
  FROM lake_rows, json_each(metrics) m JOIN json_each(observation) cell ON cell.key = m.value
  WHERE EXISTS (SELECT 1 FROM json_each(observation) observed JOIN json_each(metrics) known
                ON observed.key = known.value WHERE observed.type IN ('integer', 'real'))
)
SELECT category, remote_id, ts, metric, value, kind,
       CASE WHEN trend IS NOT NULL AND trend != '' THEN 'Xu thế: ' || CASE trend
           WHEN 'Len' THEN 'Lên' WHEN 'Xuong' THEN 'Xuống' WHEN 'BinhThuong' THEN 'Đứng'
           ELSE trend END END AS note
FROM samples
ORDER BY priority
