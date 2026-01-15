-- Snapshot do relatório na tabela faltas (produto, estoque, média de vendas).
-- VPS: psql -U bot_compras_app -d bot_compras -f sql/postgres/migrate_002_faltas_snapshot.sql
-- Depois: pm2 restart bot-whatsapp bot-dashboard --update-env

ALTER TABLE faltas
  ADD COLUMN IF NOT EXISTS preco_venda NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS marca TEXT,
  ADD COLUMN IF NOT EXISTS departamento TEXT,
  ADD COLUMN IF NOT EXISTS fornecedor TEXT,
  ADD COLUMN IF NOT EXISTS saldo_disponivel NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS saldo_reservado NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS qtd_pedido_compra NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS qtd_transf_andamento NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS est_min NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS est_max NUMERIC(14, 3),
  ADD COLUMN IF NOT EXISTS opcao_est_min VARCHAR(16),
  ADD COLUMN IF NOT EXISTS media_vendas NUMERIC(14, 4),
  ADD COLUMN IF NOT EXISTS periodo_media VARCHAR(64),
  ADD COLUMN IF NOT EXISTS valor_perdido NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS snapshot_em TIMESTAMPTZ;
