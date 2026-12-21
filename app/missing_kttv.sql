-- Keep a catalogue entry even before the first sample, but do not infer
-- water levels for custom feeds that have only ever reported other metrics.
SELECT s.id AS station_id, 'water_level_m' AS metric, 0 AS n
FROM monitoring_stations s
WHERE s.source='vgtb' AND s.category='kttv'
  AND (? IS NULL OR s.city=?)
  AND NOT EXISTS (
      SELECT 1 FROM readings
      WHERE station_id=s.id AND metric='water_level_m' AND ts BETWEEN ? AND ?
  )
  AND (
      EXISTS (SELECT 1 FROM readings WHERE station_id=s.id AND metric='water_level_m')
      OR NOT EXISTS (SELECT 1 FROM readings WHERE station_id=s.id)
  )
