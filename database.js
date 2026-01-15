const mysql = require('mysql2/promise');
require('dotenv').config();
const { nomeEmpresa, EMPRESAS, lojaIdParaErp } = require('./config');

let poolFg = null;
let poolBg = null;

/**
 * Só inclui `MEDIA_VENDAS` no SELECT se a view tiver essa coluna e definires no `.env`:
 * `DB_ESTOQUE_COM_MEDIA=1`
 * (Legado: `DB_ESTOQUE_SEM_MEDIA=1` força omitir mesmo com COM_MEDIA.)
 */
const legadoSemMedia =
  String(process.env.DB_ESTOQUE_SEM_MEDIA ?? '')
    .trim()
    .toLowerCase() === '1' ||
  String(process.env.DB_ESTOQUE_SEM_MEDIA ?? '')
    .trim()
    .toLowerCase() === 'true';
const comMediaVendas =
  !legadoSemMedia &&
  (String(process.env.DB_ESTOQUE_COM_MEDIA ?? '')
    .trim()
    .toLowerCase() === '1' ||
    String(process.env.DB_ESTOQUE_COM_MEDIA ?? '')
      .trim()
      .toLowerCase() === 'true');
const MEDIA_VENDAS_SQL = comMediaVendas ? ', MEDIA_VENDAS' : '';

const DIAS_MEDIA_VENDAS = Math.max(
  1,
  parseInt(process.env.DB_VENDAS_DIAS || process.env.DB_MEDIA_VENDAS_DIAS || '180', 10)
);

const PERIODO_MEDIA_VENDAS_PADRAO = String(
  process.env.DB_VENDAS_PERIODO || '6meses'
)
  .trim()
  .toLowerCase();

/**
 * Coluna de loja na média de vendas. Padrão `EMPFAT` (empresa de faturamento —
 * é quem efetivamente vendeu/faturou). Override: `DB_VENDAS_COL_EMPRESA` no .env.
 */
const COL_EMPRESA_MEDIA =
  String(process.env.DB_VENDAS_COL_EMPRESA || '').trim().toUpperCase() || 'EMPFAT';

const MESES_MEDIA_FECHADOS = 6;

/** Média MENSAL: soma das unidades dos 6 meses fechados ÷ 6 (meses). */
const SQL_DIVISOR_DIAS_6MESES = `${MESES_MEDIA_FECHADOS}`;

function modoPeriodo6MesesFechados(modo = PERIODO_MEDIA_VENDAS_PADRAO) {
  const m = String(modo).trim().toLowerCase();
  return m === '6meses' || m === '6meses_fechados';
}

function labelPeriodoMediaVendas() {
  return modoPeriodo6MesesFechados()
    ? `média mensal (${MESES_MEDIA_FECHADOS} meses fechados)`
    : `${DIAS_MEDIA_VENDAS} dias`;
}

console.log(
  `[database] MEDIA_VENDAS no SELECT: ${comMediaVendas ? 'sim (DB_ESTOQUE_COM_MEDIA)' : 'não — omitida'}`
);
const VIEW_MEDIA_VENDAS_PADRAO =
  String(process.env.DB_VENDAS_VIEW || '').trim() || 'VW_MEDIA_VENDAS_6M';

console.log(
  `[database] Média vendas (${labelPeriodoMediaVendas()}): view ${VIEW_MEDIA_VENDAS_PADRAO}, loja por ${COL_EMPRESA_MEDIA}`
);

/** @type {{ tipo: 'sql', sql: string } | { tipo: 'estoque' } | { tipo: 'view', view: string, cod: string, emp: string, qtd: string, dt: string } | null} */
let fonteMediaVendas = undefined;
/** Inclui `, MEDIA_VENDAS` em `buscarEstoque*` quando a coluna existir na view. */
let vwEstoqueTemMediaCol = undefined;
const cacheMediaVendas = new Map();

function normEmpresaCodigo(empresa) {
  return lojaIdParaErp(empresa ?? '001');
}

function pickColuna(fields, candidatos) {
  const upper = fields.map(f => String(f).toUpperCase());
  for (const c of candidatos) {
    const i = upper.indexOf(c.toUpperCase());
    if (i >= 0) return fields[i];
  }
  return null;
}

/** View de vendas para média mensal (6 meses fechados) — ajuste via DB_VENDAS_VIEW. */
const MAP_VIEW_MEDIA_VENDAS = {
  cod: 'CODITE',
  emp: COL_EMPRESA_MEDIA,
  qtd: 'QTDITE',
  dt: 'DTAENT',
  totori: 'TOTORI'
};

const ajusteDevolucaoTotoriDesligado =
  String(process.env.DB_VENDAS_SEM_AJUSTE_TOTORI ?? '')
    .trim()
    .toLowerCase() === '1' ||
  String(process.env.DB_VENDAS_SEM_AJUSTE_TOTORI ?? '')
    .trim()
    .toLowerCase() === 'true';

const COL_CODIGO_VENDAS = [
  'CODITE',
  'CODIGO',
  'COD_PRODUTO',
  'CODIGO_PRODUTO',
  'CODIGO_PROD',
  'CODITEM',
  'COD_ITEM',
  'PRODUTO'
];
const COL_EMPRESA_VENDAS = [
  'EMPFAT',
  'EMPORI',
  'EMPRESA',
  'FILIAL',
  'LOJA',
  'COD_EMPRESA',
  'CODFILIAL',
  'COD_FILIAL'
];
const COL_QTD_VENDAS = [
  'QTDITE',
  'QUANTIDADE',
  'QTD',
  'QTDE',
  'QTD_VENDIDA',
  'QT_VENDA',
  'QTDE_VENDIDA',
  'QUANT_VENDA',
  'QT_VENDIDA',
  'QTD_ITEM'
];
const COL_TOTORI_VENDAS = ['TOTORI', 'TOT_ORI', 'VALOR_ORIGINAL'];
const COL_DATA_VENDAS = [
  'DTAENT',
  'DATA',
  'DATA_VENDA',
  'DT_VENDA',
  'DATA_EMISSAO',
  'DT_EMISSAO',
  'EMISSAO',
  'DATA_MOVIMENTO',
  'DT_MOVIMENTO',
  'DATALANC',
  'DATA_LANCTO',
  'DT_LANCAMENTO'
];

/** Mapeia colunas da view de vendas/margem (ERP). */
function mapearColunasViewVendas(fields) {
  return {
    cod: pickColuna(fields, COL_CODIGO_VENDAS),
    emp: pickColuna(fields, COL_EMPRESA_VENDAS),
    qtd: pickColuna(fields, COL_QTD_VENDAS),
    dt: pickColuna(fields, COL_DATA_VENDAS),
    totori: pickColuna(fields, COL_TOTORI_VENDAS)
  };
}

/** Soma de quantidade: devoluções (TOTORI < 0) entram negativas, como na query de negócio. */
function expressaoSomaQtdVendas(fonte) {
  if (fonte.totori && !ajusteDevolucaoTotoriDesligado) {
    return `CASE WHEN \`${fonte.totori}\` < 0 THEN \`${fonte.qtd}\` * -1 ELSE \`${fonte.qtd}\` END`;
  }
  return `\`${fonte.qtd}\``;
}

function clausulaFiltroQtdVendas(fonte) {
  if (fonte.totori && !ajusteDevolucaoTotoriDesligado) return '';
  return `AND \`${fonte.qtd}\` > 0`;
}

function clausulaPeriodoVendas(fonte) {
  if (modoPeriodo6MesesFechados()) {
    return {
      sql: `\`${fonte.dt}\` >= DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL ${MESES_MEDIA_FECHADOS} MONTH), '%Y-%m-01')
            AND \`${fonte.dt}\` < DATE_FORMAT(CURDATE(), '%Y-%m-01')`,
      params: []
    };
  }
  return {
    sql: `\`${fonte.dt}\` >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
    params: [DIAS_MEDIA_VENDAS]
  };
}

function sqlDivisorMediaVendas() {
  if (modoPeriodo6MesesFechados()) return SQL_DIVISOR_DIAS_6MESES;
  return '?';
}

async function tentarMapearView(conn, viewName) {
  if (viewName === VIEW_MEDIA_VENDAS_PADRAO || viewName === 'VW_MEDIA_VENDAS_6M') {
    try {
      await conn.query(`SELECT 1 FROM \`${viewName}\` LIMIT 1`);
      return { tipo: 'view', view: viewName, ...MAP_VIEW_MEDIA_VENDAS };
    } catch (_) {
      /* view inacessível */
    }
  }

  try {
    const [cols] = await conn.query(`SHOW COLUMNS FROM \`${viewName}\``);
    const fields = cols.map(c => c.Field);
    const map = mapearColunasViewVendas(fields);
    if (map.cod && map.emp && map.qtd && map.dt) {
      return { tipo: 'view', view: viewName, ...map };
    }
  } catch (_) {
    /* view inacessível */
  }
  return null;
}

async function mediaPorViewVendas(conn, fonte, cod, emp) {
  const periodo = clausulaPeriodoVendas(fonte);
  const divisor = sqlDivisorMediaVendas();
  const somaQtd = expressaoSomaQtdVendas(fonte);
  const filtroQtd = clausulaFiltroQtdVendas(fonte);
  const params = [];
  if (divisor === '?') params.push(DIAS_MEDIA_VENDAS);
  params.push(cod, emp, emp, emp, ...periodo.params);

  const sql = `
    SELECT COALESCE(SUM(${somaQtd}), 0) / ${divisor} AS media
    FROM \`${fonte.view}\`
    WHERE LPAD(TRIM(CAST(\`${fonte.cod}\` AS CHAR)), 5, '0') = ?
      AND (
        CAST(\`${fonte.emp}\` AS CHAR) = ?
        OR LPAD(TRIM(CAST(\`${fonte.emp}\` AS CHAR)), 3, '0') = ?
        OR CAST(\`${fonte.emp}\` AS UNSIGNED) = CAST(? AS UNSIGNED)
      )
      AND ${periodo.sql}
      ${filtroQtd}`;
  const [rows] = await conn.query(sql, params);
  return parseNumeroDb(rows[0]?.media);
}

async function detectarMediaEmVwEstoque(conn) {
  if (vwEstoqueTemMediaCol !== undefined) return vwEstoqueTemMediaCol;
  try {
    const [cols] = await conn.query('SHOW COLUMNS FROM VW_ESTOQUE');
    vwEstoqueTemMediaCol = cols.some(c => String(c.Field).toUpperCase() === 'MEDIA_VENDAS');
  } catch (_) {
    vwEstoqueTemMediaCol = false;
  }
  return vwEstoqueTemMediaCol;
}

function sqlMediaEstoqueSelect() {
  if (vwEstoqueTemMediaCol) return ', MEDIA_VENDAS';
  if (comMediaVendas) return ', MEDIA_VENDAS';
  return '';
}

async function mediaDeVwEstoque(conn, cod, emp) {
  const [rows] = await conn.query(
    `SELECT MEDIA_VENDAS FROM VW_ESTOQUE
     WHERE CODIGO = ?
       AND (
         CAST(EMPRESA AS CHAR) = ?
         OR LPAD(TRIM(CAST(EMPRESA AS CHAR)), 3, '0') = ?
         OR CAST(EMPRESA AS UNSIGNED) = CAST(? AS UNSIGNED)
       )
     LIMIT 1`,
    [cod, emp, emp, emp]
  );
  return parseNumeroDb(rows[0]?.MEDIA_VENDAS);
}

async function resolverFonteMediaVendas(conn) {
  if (fonteMediaVendas !== undefined) return fonteMediaVendas;

  const sqlCustom = String(process.env.DB_MEDIA_VENDAS_SQL || '').trim();
  if (sqlCustom) {
    fonteMediaVendas = { tipo: 'sql', sql: sqlCustom };
    console.log('[database] Média vendas: SQL personalizado (DB_MEDIA_VENDAS_SQL)');
    return fonteMediaVendas;
  }

  const colCod = process.env.DB_VENDAS_COL_CODIGO;
  const colEmp = process.env.DB_VENDAS_COL_EMPRESA;
  const colQtd = process.env.DB_VENDAS_COL_QTD;
  const colDt = process.env.DB_VENDAS_COL_DATA;
  if (colCod && colEmp && colQtd && colDt) {
    fonteMediaVendas = {
      tipo: 'view',
      view: VIEW_MEDIA_VENDAS_PADRAO,
      cod: colCod,
      emp: colEmp,
      qtd: colQtd,
      dt: colDt
    };
    console.log(
      `[database] Média vendas: ${VIEW_MEDIA_VENDAS_PADRAO} (colunas do .env)`
    );
    return fonteMediaVendas;
  }

  const margem = await tentarMapearView(conn, VIEW_MEDIA_VENDAS_PADRAO);
  if (margem) {
    fonteMediaVendas = margem;
    console.log(
      `[database] Média vendas: ${margem.view} (${margem.cod}/${margem.emp}/${margem.qtd}/${margem.dt})`
    );
    return fonteMediaVendas;
  }

  await detectarMediaEmVwEstoque(conn);
  if (vwEstoqueTemMediaCol) {
    fonteMediaVendas = { tipo: 'estoque' };
    console.log('[database] Média vendas: VW_ESTOQUE.MEDIA_VENDAS (fallback)');
    return fonteMediaVendas;
  }

  const candidatosView = [
    'VW_MEDIA_VENDAS_6M',
    'VW_VENDAS',
    'VW_VENDAS_ITENS',
    'VW_ITENS_VENDAS',
    'VW_ITENS_VENDA',
    'VW_MOVIMENTO_VENDA',
    'VW_MOVIMENTO_VENDAS',
    'VW_MOVIMENTACAO_VENDAS',
    'ITENS_VENDAS',
    'VENDAS_ITENS'
  ];

  for (const view of candidatosView) {
    const mapped = await tentarMapearView(conn, view);
    if (mapped) {
      fonteMediaVendas = mapped;
      console.log(
        `[database] Média vendas: view detectada ${view} (${mapped.cod}/${mapped.emp}/${mapped.qtd}/${mapped.dt})`
      );
      return fonteMediaVendas;
    }
  }

  try {
    const db = process.env.DB_NAME;
    const [candidatas] = await conn.query(
      `SELECT TABLE_NAME AS viewName
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ?
       GROUP BY TABLE_NAME
       HAVING SUM(COLUMN_NAME = 'CODIGO') > 0
          AND SUM(COLUMN_NAME REGEXP '^(EMPRESA|FILIAL|LOJA)$') > 0
          AND SUM(COLUMN_NAME REGEXP '^(QUANTIDADE|QTD|QTDE)$') > 0
          AND SUM(COLUMN_NAME REGEXP 'DATA') > 0`,
      [db]
    );
    for (const { viewName } of candidatas) {
      if (candidatosView.includes(viewName)) continue;
      const [cols] = await conn.query(`SHOW COLUMNS FROM \`${viewName}\``);
      const fields = cols.map(c => c.Field);
      const map = mapearColunasViewVendas(fields);
      if (map.cod && map.emp && map.qtd && map.dt) {
        fonteMediaVendas = { tipo: 'view', view: viewName, ...map };
        console.log(
          `[database] Média vendas: view detectada (schema) ${viewName} (${map.cod}/${map.emp}/${map.qtd}/${map.dt})`
        );
        return fonteMediaVendas;
      }
    }
  } catch (_) {
    /* ignore */
  }

  fonteMediaVendas = null;
  console.warn(
    '[database] Média vendas: nenhuma view de vendas detectada — use DB_VENDAS_VIEW ou DB_MEDIA_VENDAS_SQL no .env'
  );
  return fonteMediaVendas;
}

function parseNumeroDb(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(String(val).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/**
 * Média diária de vendas: padrão 6 meses fechados (VW_MARGEM) = SUM(QTDITE) / dias do período.
 * Modo legado: DB_VENDAS_PERIODO=180d → últimos N dias (DB_VENDAS_DIAS, padrão 180).
 */
/**
 * @param {string} codigo
 * @param {string} empresa
 * @param {{ background?: boolean }} [opts] — `background: true` usa pool separado (média lenta não trava o WhatsApp)
 */
async function buscarMediaVendas180d(codigo, empresa, opts = {}) {
  const cod = String(codigo).padStart(5, '0');
  const emp = normEmpresaCodigo(empresa);
  const bg = opts.background === true;
  const cacheKey = `${cod}|${emp}|${bg ? 'bg' : 'fg'}`;
  if (cacheMediaVendas.has(cacheKey)) return cacheMediaVendas.get(cacheKey);

  let media = null;

  try {
    const conn = await obterConexaoMysql(getPool(bg));
    try {
      await detectarMediaEmVwEstoque(conn);
      const fonte = await resolverFonteMediaVendas(conn);

      if (fonte?.tipo === 'sql') {
        const [rows] = await conn.query(fonte.sql, [cod, emp]);
        media = parseNumeroDb(rows[0]?.media ?? rows[0]?.MEDIA ?? rows[0]?.MEDIA_VENDAS);
      } else if (fonte?.tipo === 'view') {
        media = await mediaPorViewVendas(conn, fonte, cod, emp);
      } else if (fonte?.tipo === 'estoque') {
        media = await mediaDeVwEstoque(conn, cod, emp);
      }

      if (media == null && vwEstoqueTemMediaCol) {
        media = await mediaDeVwEstoque(conn, cod, emp);
      }
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error(`❌ Média vendas ${cod}/${emp}:`, err.message);
  }

  // Não cachear null: null aqui significa falha de consulta (ex.: ETIMEDOUT) ou
  // fonte indisponível. Cachear envenenaria todas as chamadas seguintes do mesmo
  // produto/loja na vida do processo. Venda legítima zero retorna 0 (não null).
  if (media != null) {
    media = Math.round(media * 10000) / 10000;
    cacheMediaVendas.set(cacheKey, media);
  }
  return media;
}

const MYSQL_ACQUIRE_MS = Math.max(
  5000,
  parseInt(process.env.DB_ACQUIRE_TIMEOUT_MS || '30000', 10)
);

function opcoesPoolMysql(connectionLimit) {
  return {
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT, 10),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    waitForConnections: true,
    connectionLimit,
    /** Evita fila infinita: após N pedidos em espera, rejeita (mensagem não trava para sempre). */
    queueLimit: Math.max(0, parseInt(process.env.DB_QUEUE_LIMIT || '40', 10)),
    connectTimeout: 15000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
  };
}

/** Timeout ao pedir conexão ao pool (mysql2 não suporta acquireTimeout na pool). */
async function obterConexaoMysql(pool) {
  let timer;
  try {
    return await Promise.race([
      pool.getConnection(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`MySQL: sem conexão livre em ${MYSQL_ACQUIRE_MS}ms`)),
          MYSQL_ACQUIRE_MS
        );
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Pool principal — registo de falta, produto, estoque (rápido). */
function getPool(background = false) {
  if (background) {
    if (!poolBg) {
      const lim = Math.max(1, parseInt(process.env.DB_POOL_BG_LIMIT || '2', 10));
      poolBg = mysql.createPool(opcoesPoolMysql(lim));
    }
    return poolBg;
  }
  if (!poolFg) {
    const lim = Math.max(3, parseInt(process.env.DB_POOL_LIMIT || '12', 10));
    poolFg = mysql.createPool(opcoesPoolMysql(lim));
  }
  return poolFg;
}

/**
 * Buscar produto pelo código na VW_PRODUTOS
 * Retorna: { CODIGO, DESCRICAO, MARCA, FORNECEDOR, DEPARTAMENTO, PREVEN_1, GRUPO_PRODUTO, ATIVO_COMPRAS }
 */
async function buscarProduto(codigo) {
  const cod = String(codigo).padStart(5, '0');
  let conn;
  try {
    conn = await obterConexaoMysql(getPool(false));
    const [rows] = await conn.query(
      `SELECT CODIGO, DESCRICAO, MARCA, FORNECEDOR, DEPARTAMENTO, PREVEN_1,
              GRUPO_PRODUTO, ATIVO_COMPRAS
       FROM VW_PRODUTOS WHERE CODIGO = ? LIMIT 1`,
      [cod]
    );
    return rows[0] || null;
  } catch (err) {
    console.error('❌ Erro ao buscar produto:', err.message);
    return null;
  } finally {
    if (conn) conn.release();
  }
}

/**
 * Buscar estoque de um produto em TODAS as empresas
 * Retorna array com estoque de cada loja
 */
async function buscarEstoque(codigo) {
  try {
    const cod = String(codigo).padStart(5, '0');
    const empresaIds = Object.keys(EMPRESAS);
    const placeholders = empresaIds.map(() => '?').join(',');

    const conn = await obterConexaoMysql(getPool(false));
    await detectarMediaEmVwEstoque(conn);
    const [rows] = await conn.query(
      `SELECT CODIGO, EMPRESA, SALDO_FISICO, SALDO_DISPONIVEL, SALDO_RESERVADO,
              QTD_PEDIDO_COMPRA, QTD_TRANSF_ANDAMENTO, EST_MIN, EST_MAX, OPCAO_EST_MIN,
              ULTIMA_ENTRADA, ULTIMA_VENDA
              ${sqlMediaEstoqueSelect()}
       FROM VW_ESTOQUE WHERE CODIGO = ? AND EMPRESA IN (${placeholders})
       ORDER BY EMPRESA`,
      [cod, ...empresaIds]
    );
    conn.release();
    return rows;
  } catch (err) {
    console.error('❌ Erro ao buscar estoque:', err.message);
    return [];
  }
}

/**
 * Buscar estoque de um produto em UMA empresa específica
 */
async function buscarEstoqueEmpresa(codigo, empresa) {
  try {
    const cod = String(codigo).padStart(5, '0');
    const empNorm = String(empresa)
      .replace(/\D/g, '')
      .padStart(3, '0');
    const conn = await obterConexaoMysql(getPool(false));
    await detectarMediaEmVwEstoque(conn);
    const [rows] = await conn.query(
      `SELECT CODIGO, EMPRESA, SALDO_FISICO, SALDO_DISPONIVEL, SALDO_RESERVADO,
              QTD_PEDIDO_COMPRA, QTD_TRANSF_ANDAMENTO, EST_MIN, EST_MAX, OPCAO_EST_MIN,
              ULTIMA_ENTRADA, ULTIMA_VENDA
              ${sqlMediaEstoqueSelect()}
       FROM VW_ESTOQUE
       WHERE CODIGO = ?
         AND (
           CAST(EMPRESA AS CHAR) = ?
           OR LPAD(TRIM(CAST(EMPRESA AS CHAR)), 3, '0') = ?
           OR CAST(EMPRESA AS UNSIGNED) = CAST(? AS UNSIGNED)
         )
       LIMIT 1`,
      [cod, empNorm, empNorm, empNorm]
    );
    conn.release();
    return rows[0] || null;
  } catch (err) {
    console.error('❌ Erro ao buscar estoque empresa:', err.message);
    return null;
  }
}

function formatarLinhaEstoque(e) {
  const nome = nomeEmpresa(e.EMPRESA);
  const saldo = parseFloat(e.SALDO_DISPONIVEL);
  const icone = saldo > 0 ? '🟢' : '🔴';
  let linha = `${icone} *${nome}:* ${saldo} un.`;

  const reservado = parseFloat(e.SALDO_RESERVADO);
  if (reservado > 0) linha += ` (${reservado} reserv.)`;

  const pedido = parseFloat(e.QTD_PEDIDO_COMPRA);
  if (pedido > 0) linha += ` | 📦 ${pedido} em pedido`;

  const transf = parseFloat(e.QTD_TRANSF_ANDAMENTO);
  if (transf > 0) linha += ` | 🔄 ${transf} em transf.`;

  return `${linha}\n`;
}

/**
 * Montar mensagem formatada com info do produto + estoque
 * @param {object|null} produto
 * @param {object[]} estoques
 * @param {{ empresaFiltro?: string|null }} [opts] — se `empresaFiltro` (cód. ex. '003'), mostra só essa loja como "ESTOQUE NA LOJA"
 */
function formatarInfoProduto(produto, estoques, opts = {}) {
  if (!produto) return '❌ Produto não encontrado no sistema.';

  const empresaFiltro = opts.empresaFiltro;
  const somenteUmaLoja =
    empresaFiltro != null && empresaFiltro !== '' && String(empresaFiltro).trim() !== '';

  let msg = `📦 *PRODUTO ENCONTRADO*\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🔢 *Código:* ${produto.CODIGO}\n`;
  msg += `📝 *Descrição:* ${produto.DESCRICAO}\n`;
  msg += `🏷️ *Marca:* ${produto.MARCA || 'N/A'}\n`;
  msg += `🏭 *Fornecedor:* ${produto.FORNECEDOR || 'N/A'}\n`;
  msg += `📂 *Departamento:* ${produto.DEPARTAMENTO || 'N/A'}\n`;
  msg += `💰 *Preço:* R$ ${parseFloat(produto.PREVEN_1).toFixed(2)}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;

  const lista = Array.isArray(estoques) ? estoques : [];

  if (somenteUmaLoja) {
    msg += `📊 *ESTOQUE NA LOJA:*\n`;
    if (lista.length === 0) {
      const nome = nomeEmpresa(empresaFiltro);
      msg += `🔴 *${nome}:* 0 un.\n`;
    } else {
      lista.forEach(e => {
        msg += formatarLinhaEstoque(e);
      });
    }
  } else {
    msg += `📊 *ESTOQUE POR LOJA:*\n`;
    if (lista.length === 0) {
      msg += `  ⚠️ Sem dados de estoque\n`;
    } else {
      lista.forEach(e => {
        msg += formatarLinhaEstoque(e);
      });
    }
  }

  return msg;
}

/**
 * Testar conexão com o banco
 */
async function testarConexao() {
  try {
    const conn = await obterConexaoMysql(getPool(false));
    try {
      const [rows] = await conn.query('SELECT NOW() as agora');
      console.log('✅ Conectado ao MySQL:', rows[0].agora);
      await resolverFonteMediaVendas(conn);
    } finally {
      conn.release();
    }
    return true;
  } catch (err) {
    console.error('❌ Falha na conexão:', err.message);
    return false;
  }
}

module.exports = {
  getPool,
  buscarProduto,
  buscarEstoque,
  buscarEstoqueEmpresa,
  buscarMediaVendas180d,
  formatarInfoProduto,
  testarConexao,
  DIAS_MEDIA_VENDAS,
  MESES_MEDIA_FECHADOS,
  labelPeriodoMediaVendas,
  modoPeriodo6MesesFechados
};
