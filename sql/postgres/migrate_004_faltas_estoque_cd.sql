-- Estoque da loja CD (padrão 006) congelado no registro da falta.
-- VPS: psql -U bot_compras_app -d bot_compras -f sql/postgres/migrate_004_faltas_estoque_cd.sql

ALTER TABLE faltas
  ADD COLUMN IF NOT EXISTS saldo_disponivel_cd NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS qtd_pedido_compra_cd NUMERIC(14, 3);
