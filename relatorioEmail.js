const fs = require('fs');
const os = require('os');
const path = require('path');
const { carregar } = require('./storage');
const { gerarRelatorio } = require('./relatorio');
const {
  nomeEmpresa,
  listarGruposRelatorio,
  listarLojasGruposFaltas,
  isLojaTeste
} = require('./config');
const {
  filtrarFaltasRelatorio,
  lojaEfetivaRegisto,
  nomeArquivoRelatorio,
  montarAssuntoEmail,
  montarAssuntoEmailConsolidado,
  montarCorpoEmail,
  montarCorpoEmailConsolidado,
  normalizarLojaId
} = require('./relatorioServico');
const {
  emailRelatorioConfigurado,
  enviarEmailRelatorio,
  mascaraEmail,
  testarEmail
} = require('./email');
const {
  carregarMapaDestinatarios,
  destinatariosParaLoja,
  listarEnviosPlanejados,
  resumoConfigPainel,
  temDestinatariosConfigurados
} = require('./emailDestinatarios');
const {
  lerEstado,
  marcarDisparo,
  marcarErro
} = require('./emailAgendamentoState');

let ultimoEnvioEmail = null;
let agendamentoTimer = null;
/** Trava em memória: impede sobreposição de envios (tick de 30s vs envio que demora minutos). */
let envioAutomaticoEmAndamento = false;

function envBool(v) {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function emailAutoAtivo() {
  return envBool(process.env.RELATORIO_EMAIL_AUTO);
}

function horarioAgendado() {
  const h = String(process.env.RELATORIO_EMAIL_HORARIO || '17:50').trim();
  const m = h.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: 17, minute: 50 };
  return {
    hour: Math.min(23, Math.max(0, parseInt(m[1], 10))),
    minute: Math.min(59, Math.max(0, parseInt(m[2], 10)))
  };
}

const DIAS_SEMANA_NOME = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  terça: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6,
  sábado: 6
};

function diaSemanaAgendado() {
  let raw = String(process.env.RELATORIO_EMAIL_DIA_SEMANA ?? 'sexta')
    .trim()
    .toLowerCase();
  raw = raw.replace(/-feira$/i, '').trim();
  const ALIASES = {
    dom: 'domingo',
    seg: 'segunda',
    ter: 'terça',
    qua: 'quarta',
    qui: 'quinta',
    sex: 'sexta',
    sab: 'sábado',
    mon: 'segunda',
    tue: 'terça',
    wed: 'quarta',
    thu: 'quinta',
    fri: 'sexta',
    sat: 'sábado',
    sun: 'domingo'
  };
  if (ALIASES[raw]) raw = ALIASES[raw];
  if (DIAS_SEMANA_NOME[raw] !== undefined) return DIAS_SEMANA_NOME[raw];
  const n = parseInt(raw, 10);
  if (Number.isFinite(n) && n >= 0 && n <= 6) return n;
  return 5;
}

function labelDiaSemana(d) {
  return ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'][d] || String(d);
}

const WEEKDAY_INTL = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function fusoAgendamento() {
  return (
    String(process.env.RELATORIO_EMAIL_TZ || 'America/Sao_Paulo').trim() ||
    'America/Sao_Paulo'
  );
}

function agoraNoFusoAgendamento(ref = new Date()) {
  const tz = fusoAgendamento();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(ref);
  const get = t => parts.find(p => p.type === t)?.value;
  const wd = get('weekday');
  let hour = parseInt(get('hour'), 10);
  if (hour === 24) hour = 0;
  return {
    tz,
    day: WEEKDAY_INTL[wd] ?? ref.getDay(),
    hour,
    minute: parseInt(get('minute'), 10),
    dateKey: `${get('year')}-${get('month')}-${get('day')}`
  };
}

function toleranciaMinutosAgendamento() {
  const n = parseInt(process.env.RELATORIO_EMAIL_TOLERANCIA_MIN || '180', 10);
  if (!Number.isFinite(n) || n < 0) return 180;
  return Math.min(24 * 60, n);
}

function chaveDisparoAgendado(agora) {
  const { hour, minute } = horarioAgendado();
  return `${agora.dateKey}-${hour}:${minute}-${tipoAgendado()}-todos`;
}

function minutosDoDia(h, m) {
  return h * 60 + m;
}

/** Hoje é dia de envio (semanal) ou envio diário. */
function ehDiaDeEnvio(agora) {
  if (frequenciaAgendada() === 'diario') return true;
  return agora.day === diaSemanaAgendado();
}

/**
 * Dispara no minuto exacto ou recupera envio perdido (PM2 reiniciou, etc.).
 */
function deveDispararAgendamento(agora, estado) {
  if (!ehDiaDeEnvio(agora)) return { sim: false, motivo: 'dia' };

  const { hour, minute } = horarioAgendado();
  const chave = chaveDisparoAgendado(agora);
  if (estado.ultimaChave === chave) return { sim: false, motivo: 'ja_enviado', chave };

  const agoraMin = minutosDoDia(agora.hour, agora.minute);
  const alvoMin = minutosDoDia(hour, minute);
  const tol = toleranciaMinutosAgendamento();

  if (agoraMin === alvoMin) return { sim: true, chave, recuperacao: false };
  if (agoraMin > alvoMin && agoraMin <= alvoMin + tol) {
    return { sim: true, chave, recuperacao: true };
  }
  return { sim: false, motivo: 'fora_janela', chave };
}

function calcularProximoEnvioTexto() {
  const { hour, minute } = horarioAgendado();
  const tz = fusoAgendamento();
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const alvo = new Date();
  for (let i = 0; i < 8; i++) {
    const ref = new Date(alvo.getTime() + i * 86400000);
    const ag = agoraNoFusoAgendamento(ref);
    if (!ehDiaDeEnvio(ag)) continue;
    const agMin = minutosDoDia(ag.hour, ag.minute);
    const alvoMin = minutosDoDia(hour, minute);
    if (i === 0 && agMin > alvoMin + toleranciaMinutosAgendamento()) continue;
    if (i === 0 && agMin > alvoMin && agMin <= alvoMin + toleranciaMinutosAgendamento()) {
      return `hoje até ${hh}:${mm}+${toleranciaMinutosAgendamento()}min (${tz}) — recuperação pendente`;
    }
    if (i === 0 && agMin <= alvoMin) {
      return `hoje às ${hh}:${mm} (${tz})`;
    }
    if (i > 0) {
      return `${ag.dateKey} às ${hh}:${mm} (${tz})`;
    }
  }
  return `próximo ${labelDiaSemana(diaSemanaAgendado())} às ${hh}:${mm} (${tz})`;
}

function frequenciaAgendada() {
  const f = String(process.env.RELATORIO_EMAIL_FREQ ?? 'semanal')
    .trim()
    .toLowerCase();
  if (f === 'diario' || f === 'diário' || f === 'daily') return 'diario';
  return 'semanal';
}

function tipoAgendado() {
  if (frequenciaAgendada() === 'semanal') return 'semana';
  return process.env.RELATORIO_EMAIL_TIPO === 'semana' ? 'semana' : 'dia';
}

function labelLoja(lojaId) {
  if (!lojaId || lojaId === 'todas') return null;
  const id = normalizarLojaId(lojaId);
  return nomeEmpresa(id) || id;
}

function periodoFromOpts(opts = {}) {
  const dataDe = opts.dataDe ?? opts.data_de ?? null;
  const dataAte = opts.dataAte ?? opts.data_ate ?? null;
  if (dataDe && dataAte) return { dataDe, dataAte };
  return {};
}

function filtroRelatorioFromOpts(opts = {}) {
  const periodo = periodoFromOpts(opts);
  const base = {
    tipo: opts.tipo === 'semana' ? 'semana' : 'dia',
    excluirLojasTeste: Boolean(opts.excluirLojasTeste),
    ...periodo
  };
  if (opts.lojaId != null) base.lojaId = opts.lojaId;
  if (opts.grupoId != null) base.grupoId = opts.grupoId;
  return base;
}

/**
 * Lojas no consolidado: todas as lojas em GRUPOS (001/003/005…) + lojas com falta no período.
 * Não depende de GRUPO_IDS (só do bot WhatsApp).
 */
function listarLojasConsolidado(faltas, optsFiltro = {}) {
  const visto = new Set();
  const ids = [];

  function addLoja(lojaId, lojaNome) {
    const id = normalizarLojaId(lojaId);
    if (isLojaTeste(id, lojaNome)) return;
    if (visto.has(id)) return;
    visto.add(id);
    ids.push(id);
  }

  for (const g of listarLojasGruposFaltas()) {
    addLoja(g.empresaCodigo, g.lojaNome);
  }

  const noPeriodo = filtrarFaltasRelatorio(faltas, {
    ...optsFiltro,
    lojaId: null,
    excluirLojasTeste: true
  });
  for (const f of noPeriodo) {
    addLoja(lojaEfetivaRegisto(f), f.lojaNome);
  }

  return ids.sort();
}

/**
 * Consolidado (todasLojas): um e-mail com um Excel por loja (só lojas com registos no período).
 */
async function enviarRelatorioConsolidadoPorLoja(opts = {}) {
  const tipo = opts.tipo === 'semana' ? 'semana' : 'dia';
  const periodo = periodoFromOpts(opts);
  const filtroBase = filtroRelatorioFromOpts({ ...opts, excluirLojasTeste: true });
  let destinatarios = opts.destinatarios;
  if (!destinatarios || !destinatarios.length) {
    destinatarios = destinatariosParaLoja('todas');
  }
  if (!destinatarios.length) {
    throw new Error('Nenhum destinatário configurado para consolidado (todasLojas)');
  }

  const todas = await carregar();
  const lojaIds = listarLojasConsolidado(todas, filtroBase);
  const anexos = [];
  const caminhosTemp = [];
  const resumoLojas = [];
  let totalGeral = 0;

  console.log(
    `📧 [Consolidado] Lojas: ${lojaIds.join(', ') || '—'} | tipo=${tipo} | gerando Excel…`
  );

  for (const lid of lojaIds) {
    const dados = filtrarFaltasRelatorio(todas, {
      ...filtroBase,
      lojaId: lid
    });
    const lojaLabel = labelLoja(lid);
    if (dados.length === 0) {
      console.log(`📧 [Consolidado/${lojaLabel || lid}] 0 registo(s) no período — sem anexo`);
      continue;
    }

    const nomeAnexo = nomeArquivoRelatorio(tipo, lid, periodo);
    const caminho = path.join(
      os.tmpdir(),
      `relatorio-email-${Date.now()}-${lid}-consolidado.xlsx`
    );
    const comSnapshot = dados.filter(
      f => f.snapshotEm != null || f.mediaVendas != null || f.precoVenda != null
    ).length;
    const t0 = Date.now();
    console.log(
      `📧 [Consolidado/${lojaLabel || lid}] Excel (${dados.length} reg., ${comSnapshot} snapshot)…`
    );
    await gerarRelatorio(dados, caminho);
    console.log(
      `📧 [Consolidado/${lojaLabel || lid}] pronto em ${((Date.now() - t0) / 1000).toFixed(1)}s → ${nomeAnexo}`
    );

    anexos.push({ path: caminho, filename: nomeAnexo });
    caminhosTemp.push(caminho);
    totalGeral += dados.length;
    resumoLojas.push({
      lojaId: lid,
      lojaNome: lojaLabel || lid,
      total: dados.length,
      nomeArquivo: nomeAnexo
    });
  }

  const assunto = montarAssuntoEmailConsolidado(
    tipo,
    totalGeral,
    resumoLojas.length,
    periodo
  );
  const texto = montarCorpoEmailConsolidado(tipo, totalGeral, resumoLojas, periodo);

  try {
    console.log(
      `📧 [Consolidado] SMTP → ${destinatarios.length} destinatário(s), ${anexos.length} anexo(s)…`
    );
    const result = await enviarEmailRelatorio({
      assunto,
      texto,
      anexos: anexos.length ? anexos : undefined,
      to: destinatarios
    });

    return {
      ok: true,
      tipo,
      lojaId: 'todas',
      lojaNome: 'Todas as lojas (consolidado)',
      escopo: 'todas',
      total: totalGeral,
      comAnexo: anexos.length > 0,
      arquivosPorLoja: resumoLojas.length,
      arquivos: resumoLojas,
      destinatarios: result.destinatarios.map(mascaraEmail)
    };
  } finally {
    for (const p of caminhosTemp) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch (_) {
        /* ignore */
      }
    }
  }
}

/**
 * Um envio: uma loja (ou todas) → lista de e-mails.
 * @param {{ tipo?: 'dia'|'semana', lojaId?: string, destinatarios?: string[], dataDe?: string, dataAte?: string }} opts
 */
async function enviarRelatorioPorEmail(opts = {}) {
  if (!emailRelatorioConfigurado()) {
    throw new Error(
      'Configure SMTP_* e destinatários (config/email-relatorio.json ou .env)'
    );
  }

  const tipo = opts.tipo === 'semana' ? 'semana' : 'dia';
  const periodo = periodoFromOpts(opts);
  const lojaId = opts.lojaId || 'todas';

  if (lojaId === 'todas') {
    return enviarRelatorioConsolidadoPorLoja(opts);
  }

  const lojaLabel = labelLoja(lojaId);

  let destinatarios = opts.destinatarios;
  if (!destinatarios || !destinatarios.length) {
    destinatarios = destinatariosParaLoja(lojaId);
  }
  if (!destinatarios.length) {
    throw new Error(
      `Nenhum destinatário configurado para ${lojaLabel || lojaId || 'esta loja'}`
    );
  }

  const todas = await carregar();
  const dados = filtrarFaltasRelatorio(todas, {
    ...filtroRelatorioFromOpts({ ...opts, lojaId, excluirLojasTeste: true })
  });
  const total = dados.length;
  const comSnapshot = dados.filter(
    f => f.snapshotEm != null || f.mediaVendas != null || f.precoVenda != null
  ).length;

  const assunto = montarAssuntoEmail(tipo, total, lojaLabel, periodo);
  const texto = montarCorpoEmail(tipo, total, lojaLabel, periodo);

  let caminhoAnexo = null;
  let nomeAnexo = null;
  const sufixoLoja =
    lojaId && lojaId !== 'todas' ? normalizarLojaId(lojaId) : 'todas';

  if (total > 0) {
    nomeAnexo = nomeArquivoRelatorio(tipo, sufixoLoja, periodo);
    caminhoAnexo = path.join(
      os.tmpdir(),
      `relatorio-email-${Date.now()}-${sufixoLoja}.xlsx`
    );
    const t0 = Date.now();
    console.log(
      `📧 [${lojaLabel || lojaId}] Gerando Excel (${total} reg., ${comSnapshot} com snapshot PG)…`
    );
    await gerarRelatorio(dados, caminhoAnexo);
    console.log(
      `📧 [${lojaLabel || lojaId}] Excel pronto em ${((Date.now() - t0) / 1000).toFixed(1)}s`
    );
  }

  try {
    console.log(
      `📧 [${lojaLabel || lojaId}] Enviando SMTP para ${destinatarios.length} destinatário(s)…`
    );
    const result = await enviarEmailRelatorio({
      assunto,
      texto,
      caminhoAnexo,
      nomeAnexo,
      to: destinatarios
    });

    return {
      ok: true,
      tipo,
      lojaId,
      lojaNome: lojaLabel || 'Todas as lojas',
      total,
      comAnexo: total > 0,
      dataDe: periodo.dataDe || null,
      dataAte: periodo.dataAte || null,
      destinatarios: result.destinatarios.map(mascaraEmail)
    };
  } finally {
    if (caminhoAnexo) {
      try {
        if (fs.existsSync(caminhoAnexo)) fs.unlinkSync(caminhoAnexo);
      } catch (_) {
        /* ignore */
      }
    }
  }
}

/**
 * Dispara todos os envios do plano (cada loja + consolidado todas as lojas).
 */
async function enviarTodosRelatoriosPorEmail(opts = {}) {
  if (!emailRelatorioConfigurado()) {
    throw new Error('E-mail não configurado');
  }

  const tipo = opts.tipo === 'semana' ? 'semana' : 'dia';
  const plano =
    opts.plano ||
    listarEnviosPlanejados({ excluirTeste: Boolean(opts.excluirTeste) });
  if (!plano.length) {
    throw new Error('Nenhum destinatário em config/email-relatorio.json');
  }

  const temConsolidado = plano.some(p => p.escopo === 'todas');
  if (!temConsolidado) {
    console.warn(
      '⚠️ Plano sem consolidado: defina "todasLojas" em config/email-relatorio.json'
    );
  }

  const resultados = [];
  const falhas = [];
  console.log(
    `📧 Plano completo: ${plano.length} envio(s) (${plano.filter(p => p.escopo === 'loja').length} loja(s) + ${temConsolidado ? 1 : 0} consolidado), tipo=${tipo}`
  );

  for (const item of plano) {
    try {
      const r = await enviarRelatorioPorEmail({
        tipo,
        lojaId: item.lojaId,
        destinatarios: item.destinatarios
      });
      resultados.push({
        ...r,
        lojaNome: item.lojaNome,
        escopo: item.escopo,
        ok: true
      });
      const tag = item.escopo === 'todas' ? 'CONSOLIDADO' : item.lojaNome;
      console.log(
        `📧 E-mail [${tag}]: ${r.total} registro(s) → ${r.destinatarios.join(', ')}`
      );
    } catch (e) {
      const msg = String(e.message || e);
      falhas.push({ lojaId: item.lojaId, lojaNome: item.lojaNome, erro: msg });
      console.error(`❌ E-mail [${item.lojaNome}]: ${msg}`);
    }
  }

  const consolidadoOk = resultados.some(r => r.escopo === 'todas');
  const ok = falhas.length === 0;

  ultimoEnvioEmail = {
    ok,
    em: new Date().toISOString(),
    tipo,
    modo: 'todos',
    enviados: resultados.length,
    falhas,
    consolidadoEnviado: consolidadoOk,
    resultados
  };

  if (falhas.length > 0) {
    const err = new Error(
      `${falhas.length} envio(s) falharam${consolidadoOk ? '' : ' (consolidado não enviado)'}`
    );
    err.resultadosParciais = { ok: false, tipo, enviados: resultados.length, resultados, falhas };
    throw err;
  }

  return {
    ok: true,
    tipo,
    enviados: resultados.length,
    consolidadoEnviado: consolidadoOk,
    resultados
  };
}

/** Lojas com bot activo (mesma lista do WhatsApp) + estado do e-mail por loja. */
function listarLojasEnvioManualPainel(plano) {
  const { porLoja, todasLojas } = carregarMapaDestinatarios();
  const visto = new Set();
  const lojasBot = [];

  for (const g of listarGruposRelatorio()) {
    const lojaId = normalizarLojaId(g.empresaCodigo);
    if (visto.has(lojaId)) continue;
    visto.add(lojaId);
    const emails = porLoja[lojaId] || [];
    lojasBot.push({
      lojaId,
      lojaNome: nomeEmpresa(lojaId),
      grupoId: g.grupoId,
      temEmail: emails.length > 0,
      destinatarios: emails.map(mascaraEmail)
    });
  }

  const consolidado = {
    lojaId: 'todas',
    lojaNome: 'Todas as lojas (consolidado)',
    temEmail: todasLojas.length > 0,
    destinatarios: todasLojas.map(mascaraEmail),
    descricaoAnexos: '1 e-mail com 1 Excel por loja (com registos no período)'
  };

  const planoLista = plano || listarEnviosPlanejados();

  return {
    lojasBot,
    consolidado,
    podePlanoCompleto: planoLista.length > 0,
    totalPlano: planoLista.length
  };
}

function listarLojasSelectPainel() {
  const { dataChaveCalendario, fusoRelatorio } = require('./relatorioServico');
  const visto = new Set();
  const lojas = [];
  for (const g of listarGruposRelatorio()) {
    const lojaId = normalizarLojaId(g.empresaCodigo);
    if (visto.has(lojaId)) continue;
    visto.add(lojaId);
    lojas.push({
      lojaId,
      lojaNome: nomeEmpresa(lojaId) || lojaId
    });
  }
  lojas.sort((a, b) => a.lojaId.localeCompare(b.lojaId));
  const tz = fusoRelatorio();
  const hoje = dataChaveCalendario(new Date(), tz);
  const [y, m] = hoje.split('-');
  const dataDePadrao = `${y}-${m}-01`;
  return { lojas, dataHoje: hoje, dataDePadrao, dataAtePadrao: hoje };
}

function obterConfigEmailPainel() {
  const plano = listarEnviosPlanejados();
  const planoAuto = listarEnviosPlanejados({ excluirTeste: true });
  const resumo = resumoConfigPainel(mascaraEmail);
  const manual = listarLojasEnvioManualPainel(plano);
  const select = listarLojasSelectPainel();
  const estadoAg = lerEstado();
  return {
    configurado: emailRelatorioConfigurado(),
    temDestinatarios: temDestinatariosConfigurados(),
    ...resumo,
    ...manual,
    lojasSelect: select.lojas,
    dataHoje: select.dataHoje,
    dataDePadrao: select.dataDePadrao,
    dataAtePadrao: select.dataAtePadrao,
    auto: emailAutoAtivo(),
    horario: process.env.RELATORIO_EMAIL_HORARIO || '17:50',
    frequencia: frequenciaAgendada(),
    diaSemana: labelDiaSemana(diaSemanaAgendado()),
    fuso: fusoAgendamento(),
    tipoAuto: tipoAgendado(),
    proximoDisparo: emailAutoAtivo() ? calcularProximoEnvioTexto() : null,
    toleranciaMinutos: toleranciaMinutosAgendamento(),
    temConsolidadoAuto: planoAuto.some(p => p.escopo === 'todas'),
    ultimoAgendamento: estadoAg.ultimoDisparoEm || null,
    ultimoErroAgendamento: estadoAg.ultimoErro || null,
    ultimoEnvio: ultimoEnvioEmail,
    planoEnvio: plano.map(p => ({
      lojaId: p.lojaId,
      lojaNome: p.lojaNome,
      escopo: p.escopo,
      destinatarios: p.destinatarios.map(mascaraEmail)
    })),
    planoEnvioAuto: planoAuto.map(p => ({
      lojaId: p.lojaId,
      lojaNome: p.lojaNome,
      escopo: p.escopo,
      destinatarios: p.destinatarios.map(mascaraEmail)
    }))
  };
}

async function executarEnvioAutomatico(motivo = 'agendado') {
  const tipo = tipoAgendado();
  const plano = listarEnviosPlanejados({ excluirTeste: true });
  const nCons = plano.filter(p => p.escopo === 'todas').length;

  console.log(
    `📧 Envio automático (${tipo}) [${motivo}] — ${plano.length} e-mail(s) (${nCons ? 'inclui consolidado' : 'SEM consolidado — configure todasLojas'})…`
  );

  const r = await enviarTodosRelatoriosPorEmail({
    tipo,
    plano,
    excluirTeste: true
  });
  console.log(
    `📧 Concluído: ${r.enviados} e-mail(s); consolidado=${r.consolidadoEnviado ? 'sim' : 'não'}.`
  );
  return r;
}

async function tickAgendamentoEmail() {
  if (!emailAutoAtivo() || !emailRelatorioConfigurado()) return;

  // Evita sobreposição: o tick roda a cada 30s, mas um envio completo pode
  // demorar minutos. Sem esta trava, vários envios começam em paralelo (3 e-mails).
  if (envioAutomaticoEmAndamento) {
    console.log('📧 Envio automático já em andamento — tick ignorado (evita duplicação).');
    return;
  }

  const agora = agoraNoFusoAgendamento();
  const estado = lerEstado();
  const decisao = deveDispararAgendamento(agora, estado);
  if (!decisao.sim) return;

  if (decisao.recuperacao) {
    console.log(
      `📧 Recuperação: envio automático não feito às ${String(horarioAgendado().hour).padStart(2, '0')}:${String(horarioAgendado().minute).padStart(2, '0')} (${agora.tz}) — tentando agora.`
    );
  }

  envioAutomaticoEmAndamento = true;
  // Marca a chave ANTES de enviar: se o envio demorar, o próximo tick vê
  // `ultimaChave === chave` e não dispara de novo (defesa extra à trava em memória).
  marcarDisparo(decisao.chave, {
    tipo: tipoAgendado(),
    recuperacao: !!decisao.recuperacao,
    emAndamentoDesde: new Date().toISOString()
  });
  try {
    await executarEnvioAutomatico(decisao.recuperacao ? 'recuperacao' : 'agendado');
    marcarDisparo(decisao.chave, { tipo: tipoAgendado(), recuperacao: !!decisao.recuperacao });
  } catch (e) {
    console.error('❌ Falha no envio automático por e-mail:', e.message || e);
    marcarErro(decisao.chave, e.message || e);
    ultimoEnvioEmail =
      e.resultadosParciais ||
      {
        ok: false,
        em: new Date().toISOString(),
        erro: String(e.message || e)
      };
  } finally {
    envioAutomaticoEmAndamento = false;
  }
}

function verificarEnvioAtrasadoNaSubida() {
  if (!emailAutoAtivo() || !emailRelatorioConfigurado()) return;

  const agora = agoraNoFusoAgendamento();
  const estado = lerEstado();
  const decisao = deveDispararAgendamento(agora, estado);
  if (!decisao.sim) return;

  console.log('📧 Verificação na subida: há envio automático pendente para hoje.');
  tickAgendamentoEmail().catch(e => {
    console.error('❌ Envio automático (subida):', e.message || e);
  });
}

function iniciarAgendamentoEmailRelatorio() {
  if (agendamentoTimer) return;

  if (!emailRelatorioConfigurado()) {
    console.log(
      'ℹ️ E-mail de relatório: desactivado (SMTP_* e config/email-relatorio.json).'
    );
    return;
  }

  testarEmail()
    .then(() => {
      console.log('✅ SMTP verificado para envio de relatórios.');
      const auto = listarEnviosPlanejados({ excluirTeste: true });
      const manual = listarEnviosPlanejados();
      console.log(
        `📧 Plano automático (sexta): ${auto.length} e-mail(s) | manual (painel): ${manual.length} e-mail(s)`
      );
    })
    .catch(e => {
      console.warn('⚠️ SMTP (relatório e-mail):', e.message || e);
    });

  const plano = listarEnviosPlanejados({ excluirTeste: true });
  const nLoja = plano.filter(p => p.escopo === 'loja').length;
  const nCons = plano.filter(p => p.escopo === 'todas').length;
  console.log(
    `📧 Plano automático: ${nLoja} loja(s) + ${nCons} consolidado (todasLojas)`
  );
  if (nCons === 0) {
    console.warn(
      '⚠️ Consolidado automático desactivado: adicione "todasLojas" em config/email-relatorio.json'
    );
  }

  if (emailAutoAtivo()) {
    const { hour, minute } = horarioAgendado();
    const hh = String(hour).padStart(2, '0');
    const mm = String(minute).padStart(2, '0');
    const tz = fusoAgendamento();
    const freq =
      frequenciaAgendada() === 'diario'
        ? 'diário'
        : `semanal (${labelDiaSemana(diaSemanaAgendado())})`;
    const estado = lerEstado();
    console.log(
      `📧 Agendamento ACTIVO: ${freq}, ${tipoAgendado()}, ${hh}:${mm} (${tz}), tolerância ${toleranciaMinutosAgendamento()} min`
    );
    console.log(`📧 Próximo disparo: ${calcularProximoEnvioTexto()}`);
    if (estado.ultimoDisparoEm) {
      console.log(
        `📧 Último envio automático: ${estado.ultimoDisparoEm}${estado.ultimaChave ? ` [${estado.ultimaChave}]` : ''}`
      );
    }
    if (estado.ultimoErro) {
      console.warn(`⚠️ Último erro automático: ${estado.ultimoErro}`);
    }
  } else {
    console.log(
      'ℹ️ Agendamento automático OFF — defina RELATORIO_EMAIL_AUTO=1 no .env'
    );
  }

  agendamentoTimer = setInterval(() => {
    tickAgendamentoEmail().catch(() => {});
  }, 30_000);

  setTimeout(verificarEnvioAtrasadoNaSubida, 15_000);
}

module.exports = {
  enviarRelatorioPorEmail,
  enviarTodosRelatoriosPorEmail,
  obterConfigEmailPainel,
  iniciarAgendamentoEmailRelatorio,
  emailAutoAtivo,
  ultimoEnvioEmail: () => ultimoEnvioEmail
};
