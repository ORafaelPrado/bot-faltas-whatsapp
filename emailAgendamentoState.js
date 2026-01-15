/**
 * Estado persistente do agendamento (sobrevive a restart do PM2).
 */
const fs = require('fs');
const path = require('path');

const STATE_PATH = path.join(__dirname, 'data', 'email-agendamento-state.json');

function lerEstado() {
  try {
    if (!fs.existsSync(STATE_PATH)) return {};
    const j = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function gravarEstado(patch) {
  const dir = path.dirname(STATE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const next = { ...lerEstado(), ...patch, atualizadoEm: new Date().toISOString() };
  fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function marcarDisparo(chave, extra = {}) {
  return gravarEstado({
    ultimaChave: chave,
    ultimoDisparoEm: new Date().toISOString(),
    ultimoErro: null,
    ...extra
  });
}

function marcarErro(chave, erro) {
  return gravarEstado({
    ultimaChave: chave,
    ultimoErro: String(erro || ''),
    ultimoErroEm: new Date().toISOString()
  });
}

module.exports = {
  STATE_PATH,
  lerEstado,
  gravarEstado,
  marcarDisparo,
  marcarErro
};
