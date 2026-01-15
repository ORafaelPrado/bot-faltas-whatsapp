-- Campos extra do relatório: grupo de produto, ativo p/ compras (VM_Produtos),
-- última entrada e última venda (VM_Estoque). Guardados como texto já formatado.
-- VPS: psql -U bot_compras_app -d bot_compras -f sql/postgres/migrate_003_faltas_produto_estoque.sql
-- Depois: pm2 restart bot-whatsapp bot-dashboard --update-env

ALTER TABLE faltas
  ADD COLUMN IF NOT EXISTS grupo_produto TEXT,
  ADD COLUMN IF NOT EXISTS ativo_compras TEXT,
  ADD COLUMN IF NOT EXISTS ultima_entrada TEXT,
  ADD COLUMN IF NOT EXISTS ultima_venda TEXT;
