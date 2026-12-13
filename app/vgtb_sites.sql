WITH input(payload) AS (VALUES (?)),
sites(category, site) AS (
  SELECT 'kttv', value FROM input, json_each(payload, '$.kttv.rows')
  UNION ALL
  SELECT 'reservoir', value FROM input, json_each(payload, '$.reservoir.catalog.items')
  UNION ALL
  SELECT 'irrigation', value FROM input, json_each(payload, '$.irrigation.catalog.items')
)
SELECT category,
       CASE category WHEN 'kttv' THEN json_extract(site,'$.station_id') ELSE json_extract(site,'$.code') END AS code,
       CASE category WHEN 'kttv' THEN json_extract(site,'$.station_id') ELSE json_extract(site,'$.id') END AS remote_id,
       json_extract(site,'$.name') AS name, json_extract(site,'$.province_name') AS city,
       json_object('provider', 'vgtb-api-v1',
                   'basin', COALESCE(json_extract(site,'$.basin_name'),json_extract(site,'$.luuvuc')),
                   'river', json_extract(site,'$.river_name'), 'district', json_extract(site,'$.district_name'),
                   'bd1', json_extract(site,'$.bao_dong_1'), 'bd2', json_extract(site,'$.bao_dong_2'),
                   'bd3', json_extract(site,'$.bao_dong_3'), 'normal_level', json_extract(site,'$.muc_nuoc_dang_binh_thuong')) AS extra
FROM sites
