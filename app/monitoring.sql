CREATE TABLE IF NOT EXISTS station_profiles (
    station_id INTEGER PRIMARY KEY REFERENCES stations(id),
    category TEXT NOT NULL,
    display_name TEXT
);

-- Old collections have no profile. Only reservoir-specific measurements identify
-- historical reservoirs reliably; the same source also contains pump gauges.
CREATE VIEW IF NOT EXISTS monitoring_stations AS
SELECT s.id, s.source, COALESCE(p.display_name, s.station) AS station,
       s.city, s.lat, s.lng, s.uuid,
       COALESCE(p.category, CASE
           WHEN s.source = 'vrain' THEN 'kttv'
           WHEN s.source = 'buonkuop' AND s.station LIKE 'TTV %' THEN 'kttv'
           WHEN s.source = 'buonkuop' AND EXISTS (
               SELECT 1 FROM readings r WHERE r.station_id = s.id
                 AND r.metric IN ('inflow_m3s','turbine_flow_m3s','spill_flow_m3s','llmt_m3s','llgs_m3s')
           ) THEN 'reservoir'
       END) AS category
FROM stations s LEFT JOIN station_profiles p ON p.station_id = s.id;

CREATE VIEW IF NOT EXISTS vgtb_catalog AS
SELECT s.*, json_extract(meta.doc,'$.basin') AS basin,
       json_extract(meta.doc,'$.river') AS river, json_extract(meta.doc,'$.district') AS district,
       json_extract(meta.doc,'$.bd1') AS bd1, json_extract(meta.doc,'$.bd2') AS bd2, json_extract(meta.doc,'$.bd3') AS bd3,
       json_extract(meta.doc,'$.normal_level') AS normal_level,
       (SELECT MAX(ts) FROM readings r WHERE r.station_id=s.id AND r.value IS NOT NULL) AS last_epoch
FROM monitoring_stations s
JOIN (SELECT id, CASE WHEN json_valid(extra) THEN extra ELSE '{}' END AS doc FROM stations) meta ON meta.id=s.id
WHERE s.source='vgtb';
