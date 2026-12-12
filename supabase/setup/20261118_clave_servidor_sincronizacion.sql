-- =====================================================================
-- Clave del servidor para la sincronización mayorista (migración 20261118000000).
-- Correr en el SQL Editor DESPUÉS de la migración. Sirve también para ROTARLA
-- (la clave anterior deja de funcionar en el acto).
--
-- Genera una clave aleatoria nueva, guarda SOLO su hash (SHA-256) en
-- private.supplier_server_key y la muestra UNA vez:
--   1. Copiala en Vercel → Settings → Environment Variables:
--        nombre  SUPPLIER_SYNC_KEY
--        entorno SOLO «Production» (destildar Preview y Development)
--   2. No la guardes en ningún otro lado (ni en el repositorio ni en chats).
--      Si se pierde, se vuelve a correr este archivo y se reemplaza en Vercel.
-- Sin esta clave la base rechaza toda escritura de la sección (consultar,
-- aprobar, revertir, vincular, configurar): Preview y el navegador no la tienen.
-- =====================================================================
with nueva as (
  select replace(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text, '-', '') as clave
), guardada as (
  insert into private.supplier_server_key (id, key_hash, created_at)
  select true, sha256(convert_to(clave, 'UTF8')), now() from nueva
  on conflict (id) do update set key_hash = excluded.key_hash, created_at = excluded.created_at
  returning created_at
)
select clave as copiar_en_vercel_supplier_sync_key, guardada.created_at as creada
  from nueva, guardada;
