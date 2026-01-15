/**
 * Mapeia views/tabelas do ERP (MySQL) que podem ter vendas por produto/loja.
 * Uso: node scripts/explorar-vendas-erp.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

const RE_INTERESSE = /vend|mov|nf|nota|fatur|saida|giro|consumo|item|pedido|cupom/i;

(async () => {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT, 10),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    connectTimeout: 30000
  });

  const db = process.env.DB_NAME;
  console.log(`Base: ${db} @ ${process.env.DB_HOST}\n`);

  const [objs] = await conn.query(
    `SELECT TABLE_NAME, TABLE_TYPE
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_TYPE, TABLE_NAME`,
    [db]
  );

  const filtrados = objs.filter(o => RE_INTERESSE.test(o.TABLE_NAME));
  console.log(`Objetos com nome relevante (${filtrados.length}):\n`);

  for (const { TABLE_NAME, TABLE_TYPE } of filtrados) {
    const [cols] = await conn.query(
      `SELECT COLUMN_NAME, DATA_TYPE
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [db, TABLE_NAME]
    );
    const nomes = cols.map(c => c.COLUMN_NAME);
    const temCod = nomes.some(n => /^CODIGO$|COD.*PROD|CODITEM/i.test(n));
    const temEmp = nomes.some(n => /EMPRESA|FILIAL|LOJA/i.test(n));
    const temQtd = nomes.some(n => /QTD|QUANT|QTDE/i.test(n));
    const temData = nomes.some(n => /DATA|DT_|EMISS/i.test(n));
    const flags = [
      temCod ? 'cod' : '—',
      temEmp ? 'emp' : '—',
      temQtd ? 'qtd' : '—',
      temData ? 'data' : '—'
    ].join(' | ');

    console.log(`${TABLE_TYPE.padEnd(5)} ${TABLE_NAME}`);
    console.log(`        [${flags}]`);
    console.log(`        ${nomes.slice(0, 25).join(', ')}${nomes.length > 25 ? '…' : ''}\n`);
  }

  console.log('--- Todas as VW_* (primeiras 80) ---');
  objs.filter(o => o.TABLE_NAME.startsWith('VW_'))
    .slice(0, 80)
    .forEach(o => console.log(o.TABLE_TYPE, o.TABLE_NAME));

  await conn.end();
})().catch(e => {
  console.error('ERRO:', e.message);
  process.exit(1);
});
