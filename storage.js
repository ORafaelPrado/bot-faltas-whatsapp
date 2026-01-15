const fs = require('fs');
const path = require('path');
const {
  faltasArmazenamentoPostgres,
  listarFaltas,
  inserirFaltas,
  substituirTodasFaltas
} = require('./postgres');

const FILE = path.join(__dirname, 'dados.json');

/** Evita TRUNCATE + INSERT ao mesmo tempo (zerar vs. novo registro). */
let pgWriteChain = Promise.resolve();

function serializarEscritaPg(fn) {
  const run = pgWriteChain.then(fn);
  pgWriteChain = run.catch(() => {});
  return run;
}

/**
 * Bot WhatsApp: PostgreSQL se activo, senão `dados.json` (legado).
 */
async function carregar() {
  if (faltasArmazenamentoPostgres()) {
    return listarFaltas();
  }
  if (!fs.existsSync(FILE)) return [];
  const raw = await fs.promises.readFile(FILE, 'utf8');
  return JSON.parse(raw);
}

async function salvar(dados) {
  if (faltasArmazenamentoPostgres()) {
    await serializarEscritaPg(() => substituirTodasFaltas(dados));
    return;
  }
  await fs.promises.writeFile(FILE, JSON.stringify(dados, null, 2), 'utf8');
}

/** Acrescenta falta(s) sem regravar o histórico inteiro (corrige perda com PostgreSQL). */
async function adicionarFaltas(novas) {
  const arr = Array.isArray(novas) ? novas : [novas];
  if (arr.length === 0) return;

  if (faltasArmazenamentoPostgres()) {
    const ids = await serializarEscritaPg(() => inserirFaltas(arr));
    arr.forEach((row, i) => {
      if (ids[i] != null) row.id = ids[i];
    });
    return;
  }

  const dados = await carregar();
  dados.push(...arr);
  await fs.promises.writeFile(FILE, JSON.stringify(dados, null, 2), 'utf8');
}

/** Painel web: só PostgreSQL — nunca lê nem grava `dados.json`. */
async function carregarPainel() {
  if (!faltasArmazenamentoPostgres()) {
    const err = new Error(
      'Painel configurado para PostgreSQL apenas. Defina BOT_PG_ENABLED=1 no .env.'
    );
    err.code = 'PG_REQUIRED';
    throw err;
  }
  return listarFaltas();
}

async function salvarPainel(dados) {
  if (!faltasArmazenamentoPostgres()) {
    const err = new Error(
      'Painel configurado para PostgreSQL apenas. Defina BOT_PG_ENABLED=1 no .env.'
    );
    err.code = 'PG_REQUIRED';
    throw err;
  }
  await serializarEscritaPg(() => substituirTodasFaltas(dados));
}

module.exports = { carregar, salvar, adicionarFaltas, carregarPainel, salvarPainel };
