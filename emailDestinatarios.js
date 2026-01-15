const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { EMPRESAS, LOJA_ID_TESTE, nomeEmpresa, isLojaTeste } = require('./config');
const { normalizarLojaId } = require('./relatorioServico');

function parseListaEmails(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map(e => String(e).trim())
      .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  }
  return String(raw ?? '')
    .split(/[,;]+/)
    .map(s => s.trim())
    .filter(s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
}

function caminhoConfig() {
  const rel = process.env.RELATORIO_EMAIL_CONFIG || 'config/email-relatorio.json';
  return path.isAbsolute(rel) ? rel : path.join(__dirname, rel);
}

/** .env: `003:email1,email2|005:email3` */
function parsePorLojaEnv(raw) {
  const porLoja = {};
  String(raw || '')
    .split('|')
    .map(s => s.trim())
    .filter(Boolean)
    .forEach(bloco => {
      const idx = bloco.indexOf(':');
      if (idx < 1) return;
      const id = normalizarLojaId(bloco.slice(0, idx));
      const emails = parseListaEmails(bloco.slice(idx + 1));
      if (emails.length) porLoja[id] = emails;
    });
  return porLoja;
}

function mesclarPorLoja(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    const id = normalizarLojaId(k);
    const prev = out[id] || [];
    out[id] = [...new Set([...prev, ...v])];
  }
  return out;
}

let _mapaCache = null;
let _mapaCacheMtime = -1;
let _mapaCacheEnvKey = '';

function invalidarCacheDestinatarios() {
  _mapaCache = null;
  _mapaCacheMtime = -1;
  _mapaCacheEnvKey = '';
}

function carregarMapaDestinatarios() {
  const cfgPath = caminhoConfig();
  let mtime = 0;
  if (fs.existsSync(cfgPath)) {
    mtime = fs.statSync(cfgPath).mtimeMs;
  }
  const envKey = `${process.env.RELATORIO_EMAIL_TODAS_LOJAS}|${process.env.RELATORIO_EMAIL_POR_LOJA}|${process.env.RELATORIO_EMAIL_TO}`;
  if (_mapaCache && _mapaCacheMtime === mtime && _mapaCacheEnvKey === envKey) {
    return _mapaCache;
  }

  let todasLojas = parseListaEmails(process.env.RELATORIO_EMAIL_TODAS_LOJAS);
  let porLoja = parsePorLojaEnv(process.env.RELATORIO_EMAIL_POR_LOJA);

  if (todasLojas.length === 0) {
    todasLojas = parseListaEmails(process.env.RELATORIO_EMAIL_TO);
  }

  if (fs.existsSync(cfgPath)) {
    try {
      const j = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (Array.isArray(j.todasLojas) && j.todasLojas.length) {
        todasLojas = parseListaEmails(j.todasLojas);
      }
      if (j.porLoja && typeof j.porLoja === 'object') {
        const doArquivo = {};
        for (const [k, v] of Object.entries(j.porLoja)) {
          const emails = parseListaEmails(v);
          if (emails.length) doArquivo[normalizarLojaId(k)] = emails;
        }
        porLoja = mesclarPorLoja(doArquivo, porLoja);
      }
    } catch (e) {
      console.warn('⚠️ config email-relatorio.json:', e.message);
    }
  }

  const porLojaNorm = {};
  for (const [k, v] of Object.entries(porLoja)) {
    if (v && v.length) porLojaNorm[normalizarLojaId(k)] = [...new Set(v)];
  }

  _mapaCache = {
    todasLojas: [...new Set(todasLojas)],
    porLoja: porLojaNorm,
    arquivoConfig: fs.existsSync(cfgPath) ? cfgPath : null
  };
  _mapaCacheMtime = mtime;
  _mapaCacheEnvKey = envKey;
  return _mapaCache;
}

function temDestinatariosConfigurados() {
  const { todasLojas, porLoja } = carregarMapaDestinatarios();
  if (todasLojas.length > 0) return true;
  return Object.values(porLoja).some(a => a && a.length > 0);
}

function destinatariosParaLoja(lojaId) {
  const { todasLojas, porLoja } = carregarMapaDestinatarios();
  if (lojaId === 'todas') return todasLojas;
  return porLoja[normalizarLojaId(lojaId)] || [];
}

/**
 * Cada item = um e-mail a enviar (loja específica ou consolidado todas).
 * @param {{ excluirTeste?: boolean }} [opts]
 */
function listarEnviosPlanejados(opts = {}) {
  const { todasLojas, porLoja } = carregarMapaDestinatarios();
  const plano = [];
  const excluirTeste = Boolean(opts.excluirTeste);

  for (const lojaId of Object.keys(porLoja).sort()) {
    if (
      excluirTeste &&
      (lojaId === LOJA_ID_TESTE || isLojaTeste(lojaId, nomeEmpresa(lojaId)))
    ) {
      continue;
    }
    const destinatarios = porLoja[lojaId];
    if (!destinatarios || !destinatarios.length) continue;
    plano.push({
      lojaId,
      lojaNome: nomeEmpresa(lojaId),
      destinatarios,
      escopo: 'loja'
    });
  }

  if (todasLojas.length > 0) {
    plano.push({
      lojaId: 'todas',
      lojaNome: 'Todas as lojas (consolidado — 1 Excel por loja)',
      destinatarios: todasLojas,
      escopo: 'todas'
    });
  }

  return plano;
}

function resumoConfigPainel(mascaraFn) {
  const { todasLojas, porLoja, arquivoConfig } = carregarMapaDestinatarios();
  const mask = mascaraFn || (e => e);
  const lojas = Object.keys(porLoja)
    .sort()
    .map(lojaId => ({
      lojaId,
      lojaNome: nomeEmpresa(lojaId),
      destinatarios: (porLoja[lojaId] || []).map(mask),
      total: (porLoja[lojaId] || []).length
    }));

  const nPorLoja = Object.values(porLoja).filter(a => a && a.length).length;
  const nConsolidado = todasLojas.length > 0 ? 1 : 0;

  return {
    arquivoConfig,
    todasLojas: todasLojas.map(mask),
    totalTodasLojas: todasLojas.length,
    porLoja: lojas,
    totalEnviosPorDisparo: nPorLoja + nConsolidado,
    empresas: EMPRESAS
  };
}

module.exports = {
  parseListaEmails,
  carregarMapaDestinatarios,
  temDestinatariosConfigurados,
  destinatariosParaLoja,
  listarEnviosPlanejados,
  resumoConfigPainel,
  caminhoConfig,
  invalidarCacheDestinatarios
};
