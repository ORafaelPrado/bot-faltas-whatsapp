/**
 * Backfill de snapshot em faltas antigas (snapshot_em NULL).
 * Não altera o bot em execução — correr manualmente na VPS:
 *
 *   cd /opt/BOT-COMPRAS
 *   node scripts/reprocessar-snapshot-faltas.js --dry-run
 *   node scripts/reprocessar-snapshot-faltas.js
 *
 * Recalcular SÓ a média de vendas dos registos já com snapshot
 * (ex.: após mudar a regra para média mensal ÷6):
 *
 *   node scripts/reprocessar-snapshot-faltas.js --recalc-media --dry-run
 *   node scripts/reprocessar-snapshot-faltas.js --recalc-media
 *
 * Recalcular a média de TODOS de uma vez (RÁPIDO — 1 consulta ao ERP):
 *
 *   node scripts/reprocessar-snapshot-faltas.js --recalc-media-rapido --dry-run
 *   node scripts/reprocessar-snapshot-faltas.js --recalc-media-rapido
 *
 * Preencher campos do snapshot (grupo, ativo, última entrada/venda, estoque 006):
 *
 *   node scripts/reprocessar-snapshot-faltas.js --backfill-campos --desde=2026-06-22 --dry-run
 *   node scripts/reprocessar-snapshot-faltas.js --backfill-campos --desde=2026-06-22
 *
 * Opções:
 *   --dry-run             só lista o que faria, sem UPDATE
 *   --recalc-media        recalcula media_vendas (1 consulta por registo, com retry)
 *   --recalc-media-rapido recalcula media_vendas de todos com 1 consulta agrupada
 *   --backfill-campos     preenche grupo_produto, ativo_compras, ultima_entrada, ultima_venda
 *   --desde=YYYY-MM-DD    (com --backfill-campos) só registos a partir desta data (fuso SP)
 *   --limit=N        processa no máximo N registos (padrão: todos)
 *   --delay=MS       pausa entre registos (padrão: 400 ms, alivia MySQL)
 */
// Mesmo fuso do bot (a VPS pode estar noutra região) — antes de qualquer Date.
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { Client: PgClient } = require('pg');
const {
  getPool: getMysqlPool,
  buscarProduto,
  buscarEstoqueEmpresa,
  buscarMediaVendas180d,
  labelPeriodoMediaVendas
} = require('../database');
const { lojaIdParaErp, normalizarLojaIdConfig } = require('../config');
const { enriquecerFalta, formatDataCurta } = require('../faltaSnapshot');
const { faltasArmazenamentoPostgres, getPool } = require('../postgres');

/** Retry por registo quando a média volta null (ERP lento/ETIMEDOUT). */
const MAX_TENTATIVAS_MEDIA = Math.max(
  0,
  parseInt(process.env.RECALC_MEDIA_RETRIES || '3', 10)
);
const BACKOFF_MEDIA_MS = Math.max(
  200,
  parseInt(process.env.RECALC_MEDIA_BACKOFF_MS || '1500', 10)
);

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    recalcMedia: false,
    recalcMediaRapido: false,
    backfillCampos: false,
    desde: null,
    limit: null,
    delayMs: 400
  };
  for (const a of argv) {
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--recalc-media') opts.recalcMedia = true;
    else if (a === '--recalc-media-rapido') opts.recalcMediaRapido = true;
    else if (a === '--backfill-campos') opts.backfillCampos = true;
    else if (a.startsWith('--desde=')) opts.desde = a.slice(8).trim();
    else if (a.startsWith('--limit=')) opts.limit = parseInt(a.slice(8), 10);
    else if (a.startsWith('--delay=')) opts.delayMs = parseInt(a.slice(8), 10);
  }
  return opts;
}

const MESES_MEDIA = 6;
const LOJA_ESTOQUE_CD = String(process.env.DB_LOJA_ESTOQUE_CD || '006')
  .replace(/\D/g, '')
  .padStart(3, '0');
const COL_EMPRESA_MEDIA =
  String(process.env.DB_VENDAS_COL_EMPRESA || '').trim().toUpperCase() || 'EMPFAT';
const VIEW_MEDIA =
  String(process.env.DB_VENDAS_VIEW || '').trim() || 'VW_MEDIA_VENDAS_6M';

/**
 * Recálculo RÁPIDO: 1 única consulta agrupada ao ERP para todos os códigos,
 * depois só UPDATEs locais no PostgreSQL. Evita centenas de round-trips e ETIMEDOUT.
 * Usa 6 meses fechados + coluna de loja DB_VENDAS_COL_EMPRESA (padrão EMPFAT), ÷6.
 */
async function recalcularMediaRapido(opts) {
  console.log('📋 (rápido) A listar faltas COM snapshot…');
  const registos = await listarFaltasComSnapshot(opts.limit);
  console.log(
    `📋 Registos: ${registos.length}${opts.limit ? ` (limit=${opts.limit})` : ''}`
  );
  if (registos.length === 0) {
    console.log('✅ Nada a recalcular.');
    process.exit(0);
  }

  const codigos = [
    ...new Set(registos.map(r => String(r.codigo ?? '').padStart(5, '0')))
  ];
  console.log(
    `🔎 Códigos distintos: ${codigos.length} — loja por ${COL_EMPRESA_MEDIA}, view ${VIEW_MEDIA}`
  );
  console.log('⏳ Uma única consulta agrupada ao ERP…');

  const mapa = new Map(); // 'cod|emp(3)' -> total de unidades (com ajuste devolução)
  const pool = getMysqlPool(false);
  const conn = await pool.getConnection();
  try {
    const ph = codigos.map(() => '?').join(',');
    const sql = `
      SELECT
        LPAD(TRIM(CAST(\`CODITE\` AS CHAR)), 5, '0') AS cod,
        LPAD(TRIM(CAST(\`${COL_EMPRESA_MEDIA}\` AS CHAR)), 3, '0') AS emp,
        SUM(CASE WHEN \`TOTORI\` < 0 THEN \`QTDITE\` * -1 ELSE \`QTDITE\` END) AS total
      FROM \`${VIEW_MEDIA}\`
      WHERE LPAD(TRIM(CAST(\`CODITE\` AS CHAR)), 5, '0') IN (${ph})
        AND \`DTAENT\` >= DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL ${MESES_MEDIA} MONTH), '%Y-%m-01')
        AND \`DTAENT\` <  DATE_FORMAT(CURDATE(), '%Y-%m-01')
      GROUP BY cod, emp`;
    const [rows] = await conn.query(sql, codigos);
    for (const r of rows) {
      mapa.set(`${r.cod}|${r.emp}`, Number(r.total) || 0);
    }
    console.log(`✅ ERP: ${rows.length} combinação(ões) cod/loja com venda no período.`);
  } finally {
    conn.release();
  }

  const periodoLabel = labelPeriodoMediaVendas();
  let ok = 0;

  for (const row of registos) {
    const cod = String(row.codigo ?? '').padStart(5, '0');
    const emp = lojaIdParaErp(normalizarLojaIdConfig(row.loja_id));
    const total = mapa.get(`${cod}|${emp}`) || 0; // sem venda no período → 0 (igual à consulta única)
    const media = Math.round((total / MESES_MEDIA) * 10000) / 10000;

    if (opts.dryRun) {
      console.log(
        `  [dry-run] id=${row.id} ${cod}/${row.loja_id} ${row.media_vendas ?? '—'} → ${media}`
      );
      continue;
    }

    await atualizarMediaVendas(Number(row.id), media, periodoLabel);
    ok += 1;
  }

  if (opts.dryRun) {
    console.log('\nℹ️ dry-run: nada gravado.');
  } else {
    console.log(
      `\n📊 Recálculo rápido: ${ok} registo(s) atualizados em 1 consulta ERP. Período: ${periodoLabel}`
    );
  }
  process.exit(0);
}

function numParaPg(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function textoOuNull(val) {
  if (val == null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
}

/** Backfill das colunas novas (grupo_produto, ativo_compras, ultima_entrada, ultima_venda). */
async function listarFaltasParaCampos(desde, limit) {
  const p = getPool();
  const lim = limit != null && Number.isFinite(limit) ? Math.max(1, limit) : null;
  const params = [];
  let where = '';
  if (desde) {
    params.push(desde);
    where = `WHERE data_registro >= ($1::date) AT TIME ZONE 'America/Sao_Paulo'`;
  }
  const sql = `
    SELECT id, codigo, loja_id
    FROM faltas
    ${where}
    ORDER BY id ASC
    ${lim != null ? `LIMIT ${lim}` : ''}`;
  const r = await p.query(sql, params);
  return r.rows;
}

async function atualizarCamposProdutoEstoque(id, campos) {
  const p = getPool();
  await p.query(
    `UPDATE faltas SET
       grupo_produto = $2,
       ativo_compras = $3,
       ultima_entrada = $4,
       ultima_venda = $5,
       saldo_disponivel_cd = $6,
       qtd_pedido_compra_cd = $7
     WHERE id = $1`,
    [
      id,
      campos.grupoProduto,
      campos.ativoCompras,
      campos.ultimaEntrada,
      campos.ultimaVenda,
      numParaPg(campos.saldoDisponivelCd),
      numParaPg(campos.qtdPedidoCompraCd)
    ]
  );
}

async function backfillCampos(opts) {
  console.log(
    `📋 (campos) A listar faltas${opts.desde ? ` desde ${opts.desde}` : ' (todas)'}…`
  );
  const registos = await listarFaltasParaCampos(opts.desde, opts.limit);
  console.log(
    `📋 Registos: ${registos.length}${opts.limit ? ` (limit=${opts.limit})` : ''}`
  );
  if (registos.length === 0) {
    console.log('✅ Nada a preencher.');
    process.exit(0);
  }

  const cacheProd = new Map();
  const cacheEst = new Map();
  const cacheEstCd = new Map();
  let ok = 0;
  let erros = 0;

  for (const row of registos) {
    const id = Number(row.id);
    const cod = String(row.codigo ?? '').padStart(5, '0');
    const lojaId = normalizarLojaIdConfig(row.loja_id);
    const emp = lojaIdParaErp(lojaId);

    try {
      if (!cacheProd.has(cod)) cacheProd.set(cod, await buscarProduto(cod));
      const prod = cacheProd.get(cod);

      const keyE = `${cod}|${emp}`;
      if (!cacheEst.has(keyE)) cacheEst.set(keyE, await buscarEstoqueEmpresa(cod, emp));
      const est = cacheEst.get(keyE);

      if (!cacheEstCd.has(cod)) {
        cacheEstCd.set(cod, await buscarEstoqueEmpresa(cod, LOJA_ESTOQUE_CD));
      }
      const estCd = cacheEstCd.get(cod);

      const campos = {
        grupoProduto: textoOuNull(prod?.GRUPO_PRODUTO),
        ativoCompras: textoOuNull(prod?.ATIVO_COMPRAS),
        ultimaEntrada: est ? formatDataCurta(est.ULTIMA_ENTRADA) : null,
        ultimaVenda: est ? formatDataCurta(est.ULTIMA_VENDA) : null,
        saldoDisponivelCd: estCd != null ? numParaPg(estCd.SALDO_DISPONIVEL) : null,
        qtdPedidoCompraCd: estCd != null ? numParaPg(estCd.QTD_PEDIDO_COMPRA) : null
      };

      const resumo =
        `grupo=${campos.grupoProduto ?? '—'} ativo=${campos.ativoCompras ?? '—'} ` +
        `entrada=${campos.ultimaEntrada ?? '—'} venda=${campos.ultimaVenda ?? '—'} ` +
        `006=${campos.saldoDisponivelCd ?? '—'} ped006=${campos.qtdPedidoCompraCd ?? '—'}`;

      if (opts.dryRun) {
        console.log(`  [dry-run] id=${id} ${cod}/${lojaId} ${resumo}`);
        continue;
      }

      await atualizarCamposProdutoEstoque(id, campos);
      ok += 1;
      console.log(`  ✅ id=${id} ${cod}/${lojaId} ${resumo}`);
      if (opts.delayMs > 0) await sleep(opts.delayMs);
    } catch (err) {
      erros += 1;
      console.warn(`  ❌ id=${id} ${cod}/${lojaId}:`, err.message);
    }
  }

  if (opts.dryRun) {
    console.log('\nℹ️ dry-run: nada gravado.');
  } else {
    console.log(`\n📊 Backfill de campos: ${ok} atualizado(s), ${erros} erro(s).`);
  }
  process.exit(erros > 0 ? 1 : 0);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Ping MySQL sem `resolverFonteMediaVendas` (evita minutos de espera no início). */
async function testarMysqlRapido() {
  const pool = getMysqlPool(false);
  const conn = await pool.getConnection();
  try {
    const [rows] = await conn.query('SELECT NOW() AS agora');
    console.log('✅ MySQL OK:', rows[0].agora);
    return true;
  } finally {
    conn.release();
  }
}

/** Ping PostgreSQL com timeout curto. */
async function testarPostgresRapido() {
  const client = new PgClient({
    host: process.env.BOT_PG_HOST || '127.0.0.1',
    port: parseInt(process.env.BOT_PG_PORT || '5432', 10),
    user: process.env.BOT_PG_USER,
    password: process.env.BOT_PG_PASSWORD ?? process.env.BOT_PG_PASS ?? '',
    database: process.env.BOT_PG_DATABASE,
    connectionTimeoutMillis: 10_000
  });
  await client.connect();
  try {
    const r = await client.query('SELECT NOW() AS agora');
    console.log('✅ PostgreSQL OK:', r.rows[0].agora);
    await client.query('SELECT 1 FROM faltas LIMIT 1');
    return true;
  } finally {
    await client.end();
  }
}

async function listarFaltasSemSnapshot(limit) {
  const p = getPool();
  const lim = limit != null && Number.isFinite(limit) ? Math.max(1, limit) : null;
  const sql = `
    SELECT id, codigo, descricao, usuario, data_registro, observacao,
           grupo_id, loja_id, loja_nome, quantidade
    FROM faltas
    WHERE snapshot_em IS NULL
    ORDER BY id ASC
    ${lim != null ? `LIMIT ${lim}` : ''}`;
  const r = await p.query(sql);
  return r.rows;
}

async function listarFaltasComSnapshot(limit) {
  const p = getPool();
  const lim = limit != null && Number.isFinite(limit) ? Math.max(1, limit) : null;
  const sql = `
    SELECT id, codigo, loja_id, media_vendas, periodo_media
    FROM faltas
    WHERE snapshot_em IS NOT NULL
    ORDER BY id ASC
    ${lim != null ? `LIMIT ${lim}` : ''}`;
  const r = await p.query(sql);
  return r.rows;
}

async function atualizarMediaVendas(id, media, periodo) {
  const p = getPool();
  await p.query(
    `UPDATE faltas SET media_vendas = $2, periodo_media = $3 WHERE id = $1`,
    [id, numParaPg(media), periodo != null ? String(periodo) : null]
  );
}

async function recalcularMedia(opts) {
  console.log('📋 A listar faltas COM snapshot (para recalcular média)…');
  const registos = await listarFaltasComSnapshot(opts.limit);
  console.log(
    `\n📋 Registos com snapshot: ${registos.length}` +
      (opts.dryRun ? ' (dry-run)' : '') +
      (opts.limit ? ` (limit=${opts.limit})` : '')
  );
  if (registos.length === 0) {
    console.log('✅ Nada a recalcular.');
    process.exit(0);
  }

  const periodoLabel = labelPeriodoMediaVendas();
  let ok = 0;
  let erros = 0;
  let pulados = 0;

  if (!opts.dryRun) {
    console.log(
      '⏳ No 1.º registo pode demorar ~1–2 min (detecção da view de média no ERP). Aguarde…\n'
    );
  }

  for (const row of registos) {
    const id = Number(row.id);
    const codigo = String(row.codigo ?? '').padStart(5, '0');
    const lojaId = normalizarLojaIdConfig(row.loja_id);
    const empErp = lojaIdParaErp(lojaId);

    if (opts.dryRun) {
      console.log(
        `  [dry-run] id=${id} ${codigo}/${lojaId} média atual=${row.media_vendas ?? '—'} (${row.periodo_media ?? '—'})`
      );
      continue;
    }

    try {
      // Retry para falhas transitórias do ERP (ETIMEDOUT). media=null = consulta falhou.
      let media = await buscarMediaVendas180d(codigo, empErp);
      for (let tent = 1; media == null && tent <= MAX_TENTATIVAS_MEDIA; tent++) {
        await sleep(BACKOFF_MEDIA_MS * tent);
        media = await buscarMediaVendas180d(codigo, empErp);
      }

      // NUNCA sobrescrever um valor bom com null: se a consulta falhou, mantém o atual.
      if (media == null) {
        pulados += 1;
        console.warn(
          `  ⏭️  id=${id} ${codigo}/${lojaId}: consulta falhou — mantido ${row.media_vendas ?? '—'}`
        );
        continue;
      }

      await atualizarMediaVendas(id, media, periodoLabel);
      ok += 1;
      console.log(
        `  ✅ id=${id} ${codigo}/${lojaId} média ${row.media_vendas ?? '—'} → ${media}`
      );
      if (opts.delayMs > 0) await sleep(opts.delayMs);
    } catch (err) {
      erros += 1;
      console.warn(`  ❌ id=${id} ${codigo}/${lojaId}:`, err.message);
    }
  }

  if (!opts.dryRun) {
    console.log(
      `\n📊 Recálculo concluído: ${ok} atualizado(s), ${pulados} pulado(s) sem alterar, ${erros} erro(s). Período: ${periodoLabel}`
    );
  }
  process.exit(erros > 0 ? 1 : 0);
}

async function atualizarSnapshotCompleto(id, row) {
  const p = getPool();
  const snapshotEm =
    row.snapshotEm instanceof Date && !Number.isNaN(row.snapshotEm.getTime())
      ? row.snapshotEm
      : new Date();

  await p.query(
    `UPDATE faltas SET
      descricao = COALESCE($2, descricao),
      preco_venda = $3,
      marca = $4,
      departamento = $5,
      fornecedor = $6,
      saldo_disponivel = $7,
      saldo_reservado = $8,
      qtd_pedido_compra = $9,
      qtd_transf_andamento = $10,
      est_min = $11,
      est_max = $12,
      opcao_est_min = $13,
      media_vendas = $14,
      periodo_media = $15,
      valor_perdido = $16,
      snapshot_em = $17,
      grupo_produto = $18,
      ativo_compras = $19,
      ultima_entrada = $20,
      ultima_venda = $21,
      saldo_disponivel_cd = $22,
      qtd_pedido_compra_cd = $23
     WHERE id = $1`,
    [
      id,
      row.descricao != null ? String(row.descricao) : null,
      numParaPg(row.precoVenda),
      row.marca != null ? String(row.marca) : null,
      row.departamento != null ? String(row.departamento) : null,
      row.fornecedor != null ? String(row.fornecedor) : null,
      numParaPg(row.saldoDisponivel),
      numParaPg(row.saldoReservado),
      numParaPg(row.qtdPedidoCompra),
      numParaPg(row.qtdTransfAndamento),
      numParaPg(row.estMin),
      numParaPg(row.estMax),
      row.opcaoEstMin != null ? String(row.opcaoEstMin) : null,
      numParaPg(row.mediaVendas),
      row.periodoMedia != null ? String(row.periodoMedia) : null,
      numParaPg(row.valorPerdido),
      snapshotEm,
      row.grupoProduto != null ? String(row.grupoProduto) : null,
      row.ativoCompras != null ? String(row.ativoCompras) : null,
      row.ultimaEntrada != null ? String(row.ultimaEntrada) : null,
      row.ultimaVenda != null ? String(row.ultimaVenda) : null,
      numParaPg(row.saldoDisponivelCd),
      numParaPg(row.qtdPedidoCompraCd)
    ]
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!faltasArmazenamentoPostgres()) {
    console.error('❌ PostgreSQL de faltas não configurado (BOT_PG_ENABLED + credenciais).');
    process.exit(1);
  }

  console.log('🔌 A testar MySQL (ping rápido)…');
  try {
    if (!(await testarMysqlRapido())) process.exit(1);
  } catch (err) {
    console.error('❌ MySQL:', err.message);
    process.exit(1);
  }

  console.log('🔌 A testar PostgreSQL…');
  try {
    if (!(await testarPostgresRapido())) process.exit(1);
  } catch (err) {
    console.error('❌ PostgreSQL:', err.message);
    process.exit(1);
  }

  if (opts.backfillCampos) {
    await backfillCampos(opts);
    return;
  }

  if (opts.recalcMediaRapido) {
    await recalcularMediaRapido(opts);
    return;
  }

  if (opts.recalcMedia) {
    await recalcularMedia(opts);
    return;
  }

  console.log('📋 A listar faltas sem snapshot…');
  const pendentes = await listarFaltasSemSnapshot(opts.limit);
  console.log(
    `\n📋 Faltas sem snapshot: ${pendentes.length}` +
      (opts.dryRun ? ' (dry-run)' : '') +
      (opts.limit ? ` (limit=${opts.limit})` : '')
  );

  if (pendentes.length === 0) {
    console.log('✅ Nada a reprocessar.');
    process.exit(0);
  }

  let ok = 0;
  let semProduto = 0;
  let erros = 0;

  if (!opts.dryRun) {
    console.log(
      '⏳ No 1.º registo o script pode demorar ~1–2 min (detecção da view de média no ERP remoto). Aguarde…\n'
    );
  }

  for (const row of pendentes) {
    const id = Number(row.id);
    const codigo = String(row.codigo ?? '').padStart(5, '0');
    const lojaId = normalizarLojaIdConfig(row.loja_id);
    const empErp = lojaIdParaErp(lojaId);

    if (opts.dryRun) {
      console.log(`  [dry-run] id=${id} ${codigo} loja=${lojaId} (ERP ${empErp})`);
      continue;
    }

    try {
      const produto = await buscarProduto(codigo);
      if (!produto) {
        console.warn(`  ⚠️ id=${id} ${codigo}/${lojaId}: produto não encontrado no MySQL — ignorado`);
        semProduto += 1;
        continue;
      }

      const estoqueLoja = await buscarEstoqueEmpresa(codigo, empErp);
      const estoqueCd = await buscarEstoqueEmpresa(codigo, LOJA_ESTOQUE_CD);

      const enriquecida = await enriquecerFalta(
        {
          codigo,
          descricao: row.descricao,
          usuario: row.usuario,
          data: row.data_registro,
          observacao: row.observacao,
          grupoId: row.grupo_id,
          lojaId,
          lojaNome: row.loja_nome,
          quantidade: row.quantidade
        },
        { produto, estoqueLoja: estoqueLoja || null, estoqueCd: estoqueCd || null }
      );

      await atualizarSnapshotCompleto(id, enriquecida);
      ok += 1;
      console.log(
        `  ✅ id=${id} ${codigo}/${lojaId} preço=${enriquecida.precoVenda ?? '—'} média=${enriquecida.mediaVendas ?? '—'}`
      );

      if (opts.delayMs > 0) await sleep(opts.delayMs);
    } catch (err) {
      erros += 1;
      console.warn(`  ❌ id=${id} ${codigo}/${lojaId}:`, err.message);
    }
  }

  if (!opts.dryRun) {
    console.log(`\n📊 Concluído: ${ok} atualizado(s), ${semProduto} sem produto, ${erros} erro(s).`);
    const p = getPool();
    const rest = await p.query(
      `SELECT COUNT(*)::int AS n FROM faltas WHERE snapshot_em IS NULL`
    );
    console.log(`   Restantes sem snapshot: ${rest.rows[0].n}`);
  }

  process.exit(erros > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('❌', err);
  process.exit(1);
});
