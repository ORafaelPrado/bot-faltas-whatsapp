const { Pool } = require('pg');
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { normalizarLojaIdConfig } = require('./config');

let pool = null;

const COLS_FALTAS_BASE = `
  id, codigo, descricao, usuario, data_registro, observacao,
  grupo_id, loja_id, loja_nome, quantidade, criado_em`;

const COLS_FALTAS_SNAPSHOT = `
  preco_venda, marca, departamento, fornecedor,
  saldo_disponivel, saldo_reservado, qtd_pedido_compra, qtd_transf_andamento,
  est_min, est_max, opcao_est_min, media_vendas, periodo_media, valor_perdido, snapshot_em,
  grupo_produto, ativo_compras, ultima_entrada, ultima_venda,
  saldo_disponivel_cd, qtd_pedido_compra_cd`;

const COLS_FALTAS_SELECT = `${COLS_FALTAS_BASE}, ${COLS_FALTAS_SNAPSHOT}`;

function pgEnabled() {
  const v = String(process.env.BOT_PG_ENABLED ?? '')
    .trim()
    .toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function credenciaisPgMinimas() {
  return Boolean(process.env.BOT_PG_USER && process.env.BOT_PG_DATABASE);
}

/** Faltas: só PostgreSQL quando activo e credenciais OK (sem `dados.json`). */
function faltasArmazenamentoPostgres() {
  return pgEnabled() && credenciaisPgMinimas();
}

/** Aceita `BOT_PG_PASSWORD` ou `BOT_PG_PASS`. */
function senhaPg() {
  return process.env.BOT_PG_PASSWORD ?? process.env.BOT_PG_PASS ?? '';
}

function getPool() {
  if (!pgEnabled() || !credenciaisPgMinimas()) return null;
  if (!pool) {
    pool = new Pool({
      host: process.env.BOT_PG_HOST || '127.0.0.1',
      port: parseInt(process.env.BOT_PG_PORT || '5432', 10),
      user: process.env.BOT_PG_USER,
      password: senhaPg(),
      database: process.env.BOT_PG_DATABASE,
      max: 8,
      idleTimeoutMillis: 30_000
    });
  }
  return pool;
}

function dataParaPg(row) {
  const d = row.data;
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? new Date() : t;
}

function qtdParaPg(row) {
  const n = Number(row.quantidade);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function numParaPg(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function rowParaFalta(row) {
  return {
    id: row.id != null ? Number(row.id) : undefined,
    codigo: row.codigo,
    descricao: row.descricao,
    usuario: row.usuario,
    data: row.data_registro,
    observacao: row.observacao,
    grupoId: row.grupo_id,
    lojaId: row.loja_id,
    lojaNome: row.loja_nome,
    quantidade: row.quantidade != null ? Number(row.quantidade) : 1,
    precoVenda: numParaPg(row.preco_venda),
    marca: row.marca,
    departamento: row.departamento,
    fornecedor: row.fornecedor,
    saldoDisponivel: numParaPg(row.saldo_disponivel),
    saldoReservado: numParaPg(row.saldo_reservado),
    qtdPedidoCompra: numParaPg(row.qtd_pedido_compra),
    qtdTransfAndamento: numParaPg(row.qtd_transf_andamento),
    estMin: numParaPg(row.est_min),
    estMax: numParaPg(row.est_max),
    opcaoEstMin: row.opcao_est_min,
    mediaVendas: numParaPg(row.media_vendas),
    periodoMedia: row.periodo_media,
    valorPerdido: numParaPg(row.valor_perdido),
    snapshotEm: row.snapshot_em,
    grupoProduto: row.grupo_produto,
    ativoCompras: row.ativo_compras,
    ultimaEntrada: row.ultima_entrada,
    ultimaVenda: row.ultima_venda,
    saldoDisponivelCd: numParaPg(row.saldo_disponivel_cd),
    qtdPedidoCompraCd: numParaPg(row.qtd_pedido_compra_cd)
  };
}

/**
 * Lista todas as faltas (mesmo formato que o antigo `dados.json`).
 */
async function listarFaltas() {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL não configurado para faltas');
  const r = await p.query(
    `SELECT ${COLS_FALTAS_SELECT} FROM faltas ORDER BY data_registro ASC, id ASC`
  );
  return r.rows.map(rowParaFalta);
}

const INSERT_SQL = `
  INSERT INTO faltas (
    codigo, descricao, usuario, data_registro, observacao,
    grupo_id, loja_id, loja_nome, quantidade,
    preco_venda, marca, departamento, fornecedor,
    saldo_disponivel, saldo_reservado, qtd_pedido_compra, qtd_transf_andamento,
    est_min, est_max, opcao_est_min, media_vendas, periodo_media, valor_perdido, snapshot_em,
    grupo_produto, ativo_compras, ultima_entrada, ultima_venda,
    saldo_disponivel_cd, qtd_pedido_compra_cd
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9,
    $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
    $25, $26, $27, $28, $29, $30
  )
`;

function valoresInsertFalta(row) {
  const snapshotEm =
    row.snapshotEm instanceof Date && !Number.isNaN(row.snapshotEm.getTime())
      ? row.snapshotEm
      : row.snapshotEm
        ? new Date(row.snapshotEm)
        : row.snapshot_em
          ? new Date(row.snapshot_em)
          : null;

  return [
    String(row.codigo ?? '').trim(),
    row.descricao != null ? String(row.descricao) : null,
    row.usuario != null ? String(row.usuario) : null,
    dataParaPg(row),
    row.observacao != null ? String(row.observacao) : null,
    String(row.grupoId ?? ''),
    normalizarLojaIdConfig(row.lojaId ?? '001'),
    row.lojaNome != null ? String(row.lojaNome) : null,
    qtdParaPg(row),
    numParaPg(row.precoVenda ?? row.preco_venda),
    row.marca != null ? String(row.marca) : null,
    row.departamento != null ? String(row.departamento) : null,
    row.fornecedor != null ? String(row.fornecedor) : null,
    numParaPg(row.saldoDisponivel ?? row.saldo_disponivel),
    numParaPg(row.saldoReservado ?? row.saldo_reservado),
    numParaPg(row.qtdPedidoCompra ?? row.qtd_pedido_compra),
    numParaPg(row.qtdTransfAndamento ?? row.qtd_transf_andamento),
    numParaPg(row.estMin ?? row.est_min),
    numParaPg(row.estMax ?? row.est_max),
    row.opcaoEstMin != null
      ? String(row.opcaoEstMin)
      : row.opcao_est_min != null
        ? String(row.opcao_est_min)
        : null,
    numParaPg(row.mediaVendas ?? row.media_vendas),
    row.periodoMedia != null
      ? String(row.periodoMedia)
      : row.periodo_media != null
        ? String(row.periodo_media)
        : null,
    numParaPg(row.valorPerdido ?? row.valor_perdido),
    snapshotEm,
    row.grupoProduto != null
      ? String(row.grupoProduto)
      : row.grupo_produto != null
        ? String(row.grupo_produto)
        : null,
    row.ativoCompras != null
      ? String(row.ativoCompras)
      : row.ativo_compras != null
        ? String(row.ativo_compras)
        : null,
    row.ultimaEntrada != null
      ? String(row.ultimaEntrada)
      : row.ultima_entrada != null
        ? String(row.ultima_entrada)
        : null,
    row.ultimaVenda != null
      ? String(row.ultimaVenda)
      : row.ultima_venda != null
        ? String(row.ultima_venda)
        : null,
    numParaPg(row.saldoDisponivelCd ?? row.saldo_disponivel_cd),
    numParaPg(row.qtdPedidoCompraCd ?? row.qtd_pedido_compra_cd)
  ];
}

/** Atualiza média após snapshot parcial (background). */
async function atualizarMediaSnapshotFalta(id, campos) {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL não configurado para faltas');
  const faltaId = Number(id);
  if (!Number.isFinite(faltaId)) return false;

  await p.query(
    `UPDATE faltas SET
      media_vendas = $2,
      periodo_media = $3,
      snapshot_em = COALESCE(snapshot_em, NOW())
     WHERE id = $1`,
    [faltaId, numParaPg(campos.mediaVendas), campos.periodoMedia ?? null]
  );
  return true;
}

/** Faltas com snapshot parcial aguardando média (retry após restart). */
async function listarIdsSemMediaSnapshot(limit = 80) {
  const p = getPool();
  if (!p) return [];
  const lim = Math.min(Math.max(parseInt(limit, 10) || 80, 1), 500);
  const r = await p.query(
    `SELECT id, codigo, loja_id
     FROM faltas
     WHERE snapshot_em IS NOT NULL
       AND media_vendas IS NULL
     ORDER BY id DESC
     LIMIT $1`,
    [lim]
  );
  return r.rows;
}

/** Insere um ou mais registos sem apagar os existentes (uso do bot ao registrar falta). */
async function inserirFaltas(rows) {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL não configurado para faltas');
  const arr = Array.isArray(rows) ? rows : [rows];
  if (arr.length === 0) return [];

  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const ids = [];
    for (const row of arr) {
      const r = await client.query(`${INSERT_SQL} RETURNING id`, valoresInsertFalta(row));
      ids.push(Number(r.rows[0].id));
    }
    await client.query('COMMIT');
    return ids;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Substitui toda a lista (equivalente a gravar o `dados.json` completo).
 */
async function substituirTodasFaltas(dados) {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL não configurado para faltas');
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    await client.query('TRUNCATE TABLE faltas RESTART IDENTITY');
    const arr = Array.isArray(dados) ? dados : [];
    for (const row of arr) {
      await client.query(INSERT_SQL, valoresInsertFalta(row));
    }
    await client.query('COMMIT');
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
}

async function testarConexaoPostgres() {
  if (!faltasArmazenamentoPostgres()) {
    console.log('ℹ️ Faltas: armazenamento em arquivo (dados.json). Defina BOT_PG_ENABLED=1 para usar PostgreSQL.');
    return false;
  }
  const p = getPool();
  if (!p) return false;
  const r = await p.query('SELECT NOW() AS agora');
  console.log('✅ PostgreSQL (faltas):', r.rows[0].agora);
  await p.query('SELECT 1 FROM faltas LIMIT 1');
  return true;
}

/** Metadados da base (painel — aba Banco de Dados). */
async function obterInfoBanco() {
  if (!faltasArmazenamentoPostgres()) {
    return {
      ativo: false,
      armazenamento: 'arquivo',
      mensagem: 'PostgreSQL desactivado. Defina BOT_PG_ENABLED=1 no .env.'
    };
  }
  const p = getPool();
  if (!p) {
    return { ativo: false, armazenamento: 'arquivo', mensagem: 'Pool PostgreSQL indisponível' };
  }

  const host = process.env.BOT_PG_HOST || '127.0.0.1';
  const port = parseInt(process.env.BOT_PG_PORT || '5432', 10);
  const database = process.env.BOT_PG_DATABASE || '';
  const user = process.env.BOT_PG_USER || '';

  const [agoraR, statsR, lojasR] = await Promise.all([
    p.query('SELECT NOW() AS agora, version() AS versao'),
    p.query(`
      SELECT
        COUNT(*)::int AS total,
        MIN(data_registro) AS primeira,
        MAX(data_registro) AS ultima,
        COUNT(DISTINCT codigo)::int AS produtos_unicos,
        COUNT(DISTINCT loja_id)::int AS lojas,
        COUNT(*) FILTER (WHERE snapshot_em IS NOT NULL)::int AS com_snapshot
      FROM faltas
    `),
    p.query(`
      SELECT loja_id, loja_nome, COUNT(*)::int AS qtd
      FROM faltas
      GROUP BY loja_id, loja_nome
      ORDER BY qtd DESC, loja_id
    `)
  ]);

  const s = statsR.rows[0];
  return {
    ativo: true,
    armazenamento: 'postgresql',
    conectado: true,
    servidor: { host, port, database, user },
    tabela: 'faltas',
    agoraServidor: agoraR.rows[0].agora,
    versaoPostgres: agoraR.rows[0].versao,
    estatisticas: {
      total: s.total,
      primeira: s.primeira,
      ultima: s.ultima,
      produtosUnicos: s.produtos_unicos,
      lojas: s.lojas,
      comSnapshot: s.com_snapshot
    },
    porLoja: lojasR.rows.map(r => ({
      lojaId: r.loja_id,
      lojaNome: r.loja_nome,
      qtd: r.qtd
    }))
  };
}

/**
 * Lista faltas com paginação (painel).
 * @param {{ limit?: number, offset?: number, loja?: string, busca?: string }} opts
 */
async function listarFaltasPaginado(opts = {}) {
  const p = getPool();
  if (!p) throw new Error('PostgreSQL não configurado para faltas');

  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
  const params = [];
  const where = [];

  if (opts.loja && opts.loja !== 'todas') {
    params.push(String(opts.loja).replace(/\D/g, '').padStart(3, '0'));
    where.push(`loja_id = $${params.length}`);
  }

  const busca = String(opts.busca || '').trim();
  if (busca) {
    params.push(`%${busca}%`);
    const i = params.length;
    where.push(
      `(codigo ILIKE $${i} OR descricao ILIKE $${i} OR usuario ILIKE $${i} OR loja_nome ILIKE $${i})`
    );
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countR = await p.query(
    `SELECT COUNT(*)::int AS total FROM faltas ${whereSql}`,
    params
  );
  const total = countR.rows[0].total;

  params.push(limit, offset);
  const limIdx = params.length - 1;
  const offIdx = params.length;

  const dataR = await p.query(
    `SELECT ${COLS_FALTAS_SELECT}
     FROM faltas ${whereSql}
     ORDER BY data_registro DESC, id DESC
     LIMIT $${limIdx} OFFSET $${offIdx}`,
    params
  );

  return {
    total,
    limit,
    offset,
    rows: dataR.rows.map(r => ({
      ...rowParaFalta(r),
      criadoEm: r.criado_em
    }))
  };
}

module.exports = {
  pgEnabled,
  credenciaisPgMinimas,
  faltasArmazenamentoPostgres,
  getPool,
  listarFaltas,
  inserirFaltas,
  atualizarMediaSnapshotFalta,
  listarIdsSemMediaSnapshot,
  substituirTodasFaltas,
  testarConexaoPostgres,
  obterInfoBanco,
  listarFaltasPaginado
};
