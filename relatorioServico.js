/**
 * Filtros e metadados partilhados (WhatsApp, e-mail, painel).
 */
const {
  isLojaTeste,
  LOJA_ID_TESTE,
  nomeEmpresa,
  normalizarLojaIdConfig,
  empresaDoGrupo
} = require('./config');

function normalizarLojaId(id) {
  return normalizarLojaIdConfig(id);
}

function fusoRelatorio() {
  return (
    String(process.env.RELATORIO_EMAIL_TZ || 'America/Sao_Paulo').trim() ||
    'America/Sao_Paulo'
  );
}

/** Data civil YYYY-MM-DD no fuso do relatório (evita Matriz “sumir” no consolidado do dia). */
function dataChaveCalendario(d, timeZone = fusoRelatorio()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(d));
}

/** Valida e normaliza AAAA-MM-DD (calendário). */
function parseDataISO(s) {
  const m = String(s ?? '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function formatDataBr(iso) {
  const p = parseDataISO(iso);
  if (!p) return String(iso ?? '');
  const [y, m, d] = p.split('-');
  return `${d}/${m}/${y}`;
}

function rotuloPeriodoDatas(dataDe, dataAte) {
  const de = formatDataBr(dataDe);
  const ate = formatDataBr(dataAte);
  if (dataDe === dataAte) return `Relatório de ${de}`;
  return `Relatório de ${de} a ${ate}`;
}

function textoPeriodoEmail(dataDe, dataAte) {
  if (!dataDe || !dataAte) return null;
  if (dataDe === dataAte) {
    return `Período: ${formatDataBr(dataDe)}.`;
  }
  return `Período: ${formatDataBr(dataDe)} a ${formatDataBr(dataAte)}.`;
}

/** Loja do registo: prioriza grupo WhatsApp (Matriz/Capão/…) se mapeado. */
function lojaEfetivaRegisto(f) {
  const empGrupo = empresaDoGrupo(f.grupoId);
  if (empGrupo) return normalizarLojaIdConfig(empGrupo);
  return normalizarLojaIdConfig(f.lojaId);
}

function registoPertenceLoja(f, lojaIdAlvo) {
  return lojaEfetivaRegisto(f) === normalizarLojaId(lojaIdAlvo);
}

/**
 * @param {object[]} faltas
 * @param {{ tipo?: 'dia'|'semana'|'geral', grupoId?: string|null, lojaId?: string|null, excluirLojasTeste?: boolean, dataDe?: string, dataAte?: string }} opts
 */
function filtrarFaltasRelatorio(faltas, opts = {}) {
  const {
    tipo = 'dia',
    grupoId = null,
    lojaId = null,
    excluirLojasTeste = false,
    dataDe: rawDe = null,
    dataAte: rawAte = null
  } = opts;
  let dados = Array.isArray(faltas) ? [...faltas] : [];

  if (grupoId) {
    dados = dados.filter(f => f.grupoId === grupoId);
  }
  if (lojaId && lojaId !== 'todas') {
    dados = dados.filter(f => registoPertenceLoja(f, lojaId));
  }

  if (excluirLojasTeste) {
    const envioSoTeste =
      lojaId && lojaId !== 'todas' && normalizarLojaId(lojaId) === LOJA_ID_TESTE;
    if (!envioSoTeste) {
      dados = dados.filter(f => {
        const ef = lojaEfetivaRegisto(f);
        return !isLojaTeste(ef, f.lojaNome || nomeEmpresa(ef));
      });
    }
  }

  const dataDe = parseDataISO(rawDe);
  const dataAte = parseDataISO(rawAte);
  const periodoCustom = Boolean(dataDe && dataAte);

  if (periodoCustom) {
    const tz = fusoRelatorio();
    const ini = dataDe <= dataAte ? dataDe : dataAte;
    const fim = dataDe <= dataAte ? dataAte : dataDe;
    dados = dados.filter(f => {
      const k = dataChaveCalendario(f.data, tz);
      return k >= ini && k <= fim;
    });
  } else if (tipo === 'dia') {
    const tz = fusoRelatorio();
    const hoje = dataChaveCalendario(new Date(), tz);
    dados = dados.filter(f => dataChaveCalendario(f.data, tz) === hoje);
  } else if (tipo === 'semana') {
    const limite = new Date();
    limite.setDate(limite.getDate() - 7);
    dados = dados.filter(f => new Date(f.data) >= limite);
  }

  return dados.sort((a, b) => new Date(a.data) - new Date(b.data));
}

function nomeArquivoRelatorio(tipo, sufixo = '', periodo = {}) {
  const hojeFmt = new Date().toLocaleDateString('pt-BR').replace(/\//g, '-');
  const suf = sufixo ? `_${sufixo}` : '';
  const de = parseDataISO(periodo.dataDe);
  const ate = parseDataISO(periodo.dataAte);
  if (de && ate) {
    const tag = de === ate ? de : `${de}_a_${ate}`;
    return `Faltas_${tag}${suf}.xlsx`;
  }
  if (tipo === 'semana') return `Faltas_semana_${hojeFmt}${suf}.xlsx`;
  if (tipo === 'geral') return `Faltas_geral_${new Date().toISOString().slice(0, 10)}${suf}.xlsx`;
  return `Faltas_${hojeFmt}${suf}.xlsx`;
}

function rotuloTipoRelatorio(tipo) {
  if (tipo === 'semana') return 'Relatório da semana (últimos 7 dias)';
  if (tipo === 'geral') return 'Relatório geral';
  return 'Relatório do dia';
}

function rotuloAssuntoRelatorio(tipo, periodo = {}) {
  const de = parseDataISO(periodo.dataDe);
  const ate = parseDataISO(periodo.dataAte);
  if (de && ate) return rotuloPeriodoDatas(de, ate);
  return rotuloTipoRelatorio(tipo);
}

function montarAssuntoEmail(tipo, total, lojaLabel, periodo = {}) {
  const hoje = new Date().toLocaleDateString('pt-BR');
  const base = rotuloAssuntoRelatorio(tipo, periodo);
  const loja = lojaLabel ? ` — ${lojaLabel}` : '';
  return `[Bot Faltas] ${base}${loja} — ${hoje} (${total} reg.)`;
}

function montarAssuntoEmailConsolidado(tipo, totalGeral, numArquivos, periodo = {}) {
  const hoje = new Date().toLocaleDateString('pt-BR');
  const base = rotuloAssuntoRelatorio(tipo, periodo);
  return `[Bot Faltas] ${base} — Consolidado (${numArquivos} loja(s)) — ${hoje} (${totalGeral} reg.)`;
}

function montarCorpoEmailConsolidado(tipo, totalGeral, resumoLojas, periodoOpts = {}) {
  const hoje = new Date().toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  });
  let periodo = textoPeriodoEmail(periodoOpts.dataDe, periodoOpts.dataAte);
  if (!periodo) {
    periodo = `Data de referência: ${hoje}.`;
    if (tipo === 'semana') {
      const ini = new Date();
      ini.setDate(ini.getDate() - 7);
      periodo = `Período: ${ini.toLocaleDateString('pt-BR')} a ${new Date().toLocaleDateString('pt-BR')}.`;
    }
  }

  if (!resumoLojas.length) {
    return (
      `Olá,\n\n` +
      `Segue o ${rotuloTipoRelatorio(tipo).toLowerCase()} consolidado (todas as lojas).\n\n` +
      `${periodo}\n` +
      `Nenhuma falta registrada no período.\n\n` +
      `— Envio automático do BOT-COMPRAS`
    );
  }

  const linhas = resumoLojas
    .map(r => `  • ${r.lojaNome} (${r.lojaId}): ${r.total} registro(s) — ${r.nomeArquivo}`)
    .join('\n');

  return (
    `Olá,\n\n` +
    `Segue em anexo o relatório consolidado: um ficheiro Excel por loja (${resumoLojas.length} anexo(s)).\n\n` +
    `${periodo}\n` +
    `Total geral: ${totalGeral} registro(s)\n\n` +
    `Ficheiros:\n${linhas}\n\n` +
    `Cada Excel contém as abas Detalhado e Resumo apenas da respectiva loja.\n\n` +
    `— Envio automático do BOT-COMPRAS`
  );
}

function montarCorpoEmail(tipo, total, lojaLabel, periodoOpts = {}) {
  const hoje = new Date().toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  });
  let periodo = textoPeriodoEmail(periodoOpts.dataDe, periodoOpts.dataAte);
  if (!periodo) {
    periodo = `Data de referência: ${hoje}.`;
    if (tipo === 'semana') {
      const ini = new Date();
      ini.setDate(ini.getDate() - 7);
      periodo = `Período: ${ini.toLocaleDateString('pt-BR')} a ${new Date().toLocaleDateString('pt-BR')}.`;
    }
  }

  const loja = lojaLabel ? `Loja/filtro: ${lojaLabel}\n` : 'Lojas: todas\n';

  if (total === 0) {
    return (
      `Olá,\n\n` +
      `Segue o ${rotuloTipoRelatorio(tipo).toLowerCase()} do sistema de faltas.\n\n` +
      `${loja}${periodo}\n` +
      `Nenhuma falta registrada no período.\n\n` +
      `— Envio automático do BOT-COMPRAS`
    );
  }

  return (
    `Olá,\n\n` +
    `Segue em anexo o Excel (${rotuloTipoRelatorio(tipo).toLowerCase()}).\n\n` +
    `${loja}${periodo}\n` +
    `Total de registros: ${total}\n\n` +
    `O ficheiro contém as abas Detalhado e Resumo (modelo padrão).\n\n` +
    `— Envio automático do BOT-COMPRAS`
  );
}

module.exports = {
  filtrarFaltasRelatorio,
  lojaEfetivaRegisto,
  registoPertenceLoja,
  fusoRelatorio,
  dataChaveCalendario,
  parseDataISO,
  formatDataBr,
  rotuloPeriodoDatas,
  nomeArquivoRelatorio,
  rotuloTipoRelatorio,
  rotuloAssuntoRelatorio,
  montarAssuntoEmail,
  montarAssuntoEmailConsolidado,
  montarCorpoEmail,
  montarCorpoEmailConsolidado,
  normalizarLojaId
};
