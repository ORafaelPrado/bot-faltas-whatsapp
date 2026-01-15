-- Base do bot (faltas registadas). Executar como superuser ou dono da base:
--   psql -U postgres -d bot_compras -f sql/postgres/schema.sql
-- Instalação existente: use migrate_002_faltas_snapshot.sql

CREATE TABLE IF NOT EXISTS faltas (
  id BIGSERIAL PRIMARY KEY,
  codigo VARCHAR(32) NOT NULL,
  descricao TEXT,
  usuario TEXT,
  data_registro TIMESTAMPTZ NOT NULL,
  observacao TEXT,
  grupo_id TEXT NOT NULL,
  loja_id VARCHAR(16) NOT NULL,
  loja_nome TEXT,
  quantidade INTEGER NOT NULL DEFAULT 1,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  preco_venda NUMERIC(12, 2),
  marca TEXT,
  departamento TEXT,
  fornecedor TEXT,
  saldo_disponivel NUMERIC(14, 3),
  saldo_reservado NUMERIC(14, 3),
  qtd_pedido_compra NUMERIC(14, 3),
  qtd_transf_andamento NUMERIC(14, 3),
  est_min NUMERIC(14, 3),
  est_max NUMERIC(14, 3),
  opcao_est_min VARCHAR(16),
  media_vendas NUMERIC(14, 4),
  periodo_media VARCHAR(64),
  valor_perdido NUMERIC(12, 2),
  snapshot_em TIMESTAMPTZ,
  grupo_produto TEXT,
  ativo_compras TEXT,
  ultima_entrada TEXT,
  ultima_venda TEXT,
  saldo_disponivel_cd NUMERIC(14, 3),
  qtd_pedido_compra_cd NUMERIC(14, 3)
);

CREATE INDEX IF NOT EXISTS idx_faltas_grupo_loja_codigo
  ON faltas (grupo_id, loja_id, codigo);

CREATE INDEX IF NOT EXISTS idx_faltas_data
  ON faltas (data_registro DESC);

CREATE INDEX IF NOT EXISTS idx_faltas_loja
  ON faltas (loja_id);
