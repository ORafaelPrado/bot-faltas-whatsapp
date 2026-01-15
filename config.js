/**
 * Configuração de lojas e grupos WhatsApp (dados fictícios para portfolio).
 * Em produção: substitua EMPRESAS, GRUPOS e GRUPO_IDS no .env.
 */

const LOJA_ID_TESTE = 'TST';

const EMPRESAS = {
  '001': 'Loja Centro',
  '002': 'Loja Norte',
  '003': 'Loja Sul',
  '004': 'Loja Leste',
  '005': 'Loja Oeste',
  '006': 'Centro de Distribuição',
  '007': 'Filial Serviços',
  '009': 'Filial Regional B',
  '012': 'Filial Regional A',
  [LOJA_ID_TESTE]: 'Grupo Testes'
};

const GRUPOS = {
  '000000000000000001@g.us': '001',
  '000000000000000002@g.us': '002',
  '000000000000000003@g.us': '003',
  '000000000000000004@g.us': '004',
  '000000000000000005@g.us': '005',
  '000000000000000006@g.us': '006',
  '000000000000000012@g.us': '012',
  '000000000000000099@g.us': LOJA_ID_TESTE
};

function normalizarLojaIdConfig(id) {
  const raw = String(id ?? '').trim().toUpperCase();
  if (!raw) return '001';
  if (raw === LOJA_ID_TESTE) return LOJA_ID_TESTE;
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '001';
  return digits.padStart(3, '0');
}

function lojaIdParaErp(lojaId) {
  const id = normalizarLojaIdConfig(lojaId);
  if (id === LOJA_ID_TESTE) {
    return normalizarLojaIdConfig(process.env.LOJA_TESTE_CODIGO_ERP || '001');
  }
  return id;
}

function isLojaTeste(lojaId, lojaNome) {
  const raw = String(lojaId ?? '').trim().toUpperCase();
  if (raw === LOJA_ID_TESTE) return true;
  if (String(lojaNome ?? '').trim() === nomeEmpresa(LOJA_ID_TESTE)) return true;
  const id = normalizarLojaIdConfig(lojaId);
  if (id === LOJA_ID_TESTE) return true;
  const erpLojaReal = normalizarLojaIdConfig(
    process.env.LOJA_TESTE_CODIGO_ERP || '001'
  );
  const extra = String(process.env.LOJAS_TESTE_IDS || '')
    .split(',')
    .map(s => normalizarLojaIdConfig(s.trim()))
    .filter(eid => eid && eid !== LOJA_ID_TESTE && eid !== erpLojaReal);
  return extra.includes(id);
}

function listarLojasGruposFaltas() {
  const visto = new Set();
  const out = [];
  for (const codigo of Object.values(GRUPOS)) {
    const id = normalizarLojaIdConfig(codigo);
    if (visto.has(id)) continue;
    visto.add(id);
    if (isLojaTeste(id, nomeEmpresa(id))) continue;
    out.push({ empresaCodigo: id, lojaNome: nomeEmpresa(id) });
  }
  return out.sort((a, b) => a.empresaCodigo.localeCompare(b.empresaCodigo));
}

function nomeEmpresa(codigo) {
  return EMPRESAS[codigo] || `Empresa ${codigo}`;
}

function empresaDoGrupo(grupoId) {
  return GRUPOS[grupoId] || null;
}

function todosGrupoIds() {
  return Object.keys(GRUPOS);
}

function idsGruposMonitorados() {
  const raw = process.env.GRUPO_IDS || process.env.GRUPO_ID || '';
  const fromEnv = raw
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  if (fromEnv.length > 0) return fromEnv;
  return Object.keys(GRUPOS);
}

function listarGruposRelatorio() {
  const mon = new Set(idsGruposMonitorados());
  return Object.entries(GRUPOS)
    .filter(([grupoId]) => mon.has(grupoId))
    .map(([grupoId, empresaCodigo]) => ({
      grupoId,
      empresaCodigo,
      lojaNome: nomeEmpresa(empresaCodigo)
    }));
}

function empresasGruposMonitorados() {
  const out = {};
  for (const g of listarGruposRelatorio()) {
    const id = normalizarLojaIdConfig(g.empresaCodigo);
    out[id] = nomeEmpresa(id);
  }
  return out;
}

function resumoGruposMonitorados() {
  const grupos = listarGruposRelatorio();
  const lojasOperacionais = new Set();
  let gruposTeste = 0;
  for (const g of grupos) {
    const id = normalizarLojaIdConfig(g.empresaCodigo);
    if (isLojaTeste(id, g.lojaNome)) {
      gruposTeste += 1;
    } else {
      lojasOperacionais.add(id);
    }
  }
  return {
    gruposWhatsApp: grupos.length,
    lojasOperacionais: lojasOperacionais.size,
    gruposTeste
  };
}

module.exports = {
  EMPRESAS,
  GRUPOS,
  LOJA_ID_TESTE,
  nomeEmpresa,
  empresaDoGrupo,
  todosGrupoIds,
  idsGruposMonitorados,
  listarGruposRelatorio,
  listarLojasGruposFaltas,
  empresasGruposMonitorados,
  resumoGruposMonitorados,
  isLojaTeste,
  normalizarLojaIdConfig,
  lojaIdParaErp
};
