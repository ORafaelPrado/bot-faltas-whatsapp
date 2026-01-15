/**
 * Diagnóstico: média de vendas (6 meses fechados por defeito) — VPS ou máquina com MySQL:
 *   node scripts/diagnostico-media-vendas.js [codigo] [empresa]
 * Ex.: node scripts/diagnostico-media-vendas.js 16000 001
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

const codTest = process.argv[2] || '50296';
const empTest = String(process.argv[3] || '003').padStart(3, '0');

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT, 10),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    connectTimeout: 30000
  });

  console.log('MySQL OK —', process.env.DB_HOST, process.env.DB_NAME);
  console.log('Teste:', codTest, 'loja', empTest, '\n');

  const viewMargem =
    process.env.DB_VENDAS_VIEW || 'VW_MEDIA_VENDAS_6M';
  console.log(`\n--- View margem: ${viewMargem} ---`);
  try {
    const [mCols] = await conn.query(`SHOW COLUMNS FROM \`${viewMargem}\``);
    const mFields = mCols.map(c => c.Field);
    console.log('Colunas:', mFields.join(', '));
    try {
      const [amostra] = await conn.query(
        `SELECT * FROM \`${viewMargem}\` LIMIT 2`
      );
      if (amostra.length) console.log('Amostra (2 linhas):', JSON.stringify(amostra[0], null, 0).slice(0, 400));
    } catch (e) {
      console.log('Amostra:', e.message);
    }

    const { buscarMediaVendas180d } = require('../database');
    const mediaCalc = await buscarMediaVendas180d(codTest, empTest);
    console.log('Média via buscarMediaVendas180d():', mediaCalc);
  } catch (e) {
    console.log('View margem:', e.message);
  }

  const [estCols] = await conn.query('SHOW COLUMNS FROM VW_ESTOQUE');
  const estFields = estCols.map(c => c.Field);
  console.log('\nVW_ESTOQUE colunas:', estFields.join(', '));
  const temMedia = estFields.some(f => f.toUpperCase() === 'MEDIA_VENDAS');
  console.log('MEDIA_VENDAS em VW_ESTOQUE:', temMedia ? 'SIM' : 'NÃO');

  if (temMedia) {
    const [r] = await conn.query(
      `SELECT EMPRESA, MEDIA_VENDAS FROM VW_ESTOQUE WHERE CODIGO = ? AND (EMPRESA = ? OR LPAD(CAST(EMPRESA AS CHAR), 3, '0') = ?)`,
      [codTest.padStart(5, '0'), empTest, empTest]
    );
    console.log('Amostra VW_ESTOQUE:', r);
  }

  const [views] = await conn.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'VIEW'
     ORDER BY TABLE_NAME`,
    [process.env.DB_NAME]
  );

  const vendasViews = [];
  for (const { TABLE_NAME: view } of views) {
    if (!/vend|mov|item|fat|saida|giro/i.test(view)) continue;
    const [cols] = await conn.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [process.env.DB_NAME, view]
    );
    const f = cols.map(c => c.COLUMN_NAME);
    const hasCod = f.some(x => /cod/i.test(x) && /prod|item|igo/i.test(x)) || f.includes('CODIGO');
    const hasEmp = f.some(x => /empresa|filial|loja/i.test(x));
    const hasQtd = f.some(x => /qtd|quant/i.test(x));
    const hasDt = f.some(x => /data|dt_|emiss/i.test(x));
    if (hasCod && hasEmp && hasQtd && hasDt) {
      vendasViews.push({ view, cols: f.join(', ') });
    }
  }

  console.log('\nViews candidatas a vendas:', vendasViews.length ? '' : '(nenhuma)');
  vendasViews.forEach(v => console.log(' -', v.view, '\n   ', v.cols));

  const [todas] = await conn.query(
    `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
    [process.env.DB_NAME]
  );
  console.log(`\nTotal de objetos visíveis para este utilizador: ${todas.length}`);
  console.log('Lista completa:');
  todas.forEach(t => console.log(`  ${t.TABLE_TYPE}\t${t.TABLE_NAME}`));

  if (!temMedia && vendasViews.length === 0) {
    console.log(`
---
CONCLUSÃO: O utilizador MySQL só vê VW_PRODUTOS e VW_ESTOQUE (sem MEDIA_VENDAS).
O bot NÃO consegue calcular média de vendas até o administrador do ERP:

  A) Incluir coluna MEDIA_VENDAS na view VW_ESTOQUE, OU
  B) Criar view VW_BOT_MEDIA_VENDAS (ou similar) com GRANT SELECT para o usuário de consulta

Depois configure no .env do bot, por exemplo:
  DB_MEDIA_VENDAS_SQL=SELECT media FROM VW_BOT_MEDIA_VENDAS WHERE CODIGO=? AND EMPRESA=?

Rode também: node scripts/explorar-vendas-erp.js
`);
  }

  await conn.end();
})().catch(e => {
  console.error('ERRO:', e.message);
  process.exit(1);
});
