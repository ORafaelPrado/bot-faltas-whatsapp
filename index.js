// Fuso horário do Brasil — a VPS pode estar noutra região (ex.: Boston/US).
// Definir antes de qualquer Date para que data/hora dos registos saiam em São Paulo.
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
require('dotenv').config();

const { gerarRelatorio, limparSufixosObservacaoBot } = require('./relatorio');
const { carregar, adicionarFaltas } = require('./storage');
const { validarFalta } = require('./ia');
const {
  buscarProduto,
  buscarEstoque,
  buscarEstoqueEmpresa,
  formatarInfoProduto,
  testarConexao
} = require('./database');
const {
  empresaDoGrupo,
  nomeEmpresa,
  idsGruposMonitorados,
  lojaIdParaErp,
  normalizarLojaIdConfig
} = require('./config');
const { testarConexaoPostgres } = require('./postgres');
const { enriquecerFaltaRapida } = require('./faltaSnapshot');
const {
  agendarSnapshotsAposRegisto,
  reprocessarSnapshotsPendentes
} = require('./snapshotBackground');

const puppeteerLaunch = {
  args: [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage'
  ]
};
if (process.env.PUPPETEER_EXECUTABLE_PATH) {
  puppeteerLaunch.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
}

const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: puppeteerLaunch
});

const GRUPOS_MONITORADOS = idsGruposMonitorados();

let faltas = [];
let ultimaAtividadeBot = Date.now();
let reiniciandoWhatsApp = false;

// 📸 Armazena mensagens de foto aguardando código do colaborador
const aguardandoCodigo = {};

/**
 * Quantidade explícita (não cruza quebra de linha: evita "Falta\n40215" virar qtd 40215).
 * Aceita: "faltou 2", "qtd 5", "2679 2un", "2679 2 un", "2679 2", "2679-2".
 */
function extrairQuantidade(texto = '') {
  if (!texto) return null;

  const ok = n => {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 && v <= 9999 ? v : null;
  };

  const strong = texto.match(
    /(?:qtd|quantidade|faltou|faltaram|faltando|faltam|falta)[^\d\n\r]{0,16}(\d{1,4})\b/i
  );
  if (strong) return ok(strong[1]);

  const pediu = texto.match(/\b(?:cliente\s+)?pediu[\s,;:]*(\d{1,4})\b/i);
  if (pediu) return ok(pediu[1]);

  // "2un", "2 un", "10 unidades", "3 und"
  const comUn = texto.match(
    /\b(\d{1,4})\s*(?:un(?:id(?:ade)?s?)?|und|pcs|peças?|pçs?)\b/i
  );
  if (comUn) return ok(comUn[1]);

  // Código seguido de quantidade: "2679 2", "2679-2", "2679 x 2"
  const aposCodigo = texto.match(/\b\d{3,}\b[\s\-x×*]+(\d{1,4})\b/i);
  if (aposCodigo) return ok(aposCodigo[1]);

  return null;
}

/** Só dígitos. */
function soDigitos(s) {
  return String(s || '').replace(/\D/g, '');
}

/** Remove 55 inicial (ex.: +55 15 99703-4118). */
function normalizarTelefoneBrDigitos(s) {
  let d = soDigitos(s);
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  return d;
}

/** Mensagem quando o código não existe na base (VW_PRODUTOS) — falta não é registrada. */
function mensagemCodigoNaoEncontradoRevisar(naoEncontrados) {
  const arr = (naoEncontrados || []).map(String).filter(Boolean);
  if (arr.length === 0) {
    return (
      '❌ *Nenhum código válido* foi encontrado no sistema.\n\n' +
      'Por favor, *revise* os números e envie *novamente*.'
    );
  }
  const linhas = arr.map(s =>
    /parece telefone/i.test(s) || s.includes('(') ? `• ${s}` : `• *${s}*`
  );
  const titulo =
    arr.length === 1
      ? '❌ *Código não encontrado* no sistema:'
      : '❌ *Códigos não encontrados* no sistema:';
  return (
    `${titulo}\n${linhas.join('\n')}\n\n` +
    'Por favor, *revise* os números e envie *novamente* após conferir.\n\n' +
    `_Nenhuma falta foi registrada para ${arr.length === 1 ? 'este código' : 'estes códigos'}._`
  );
}

/** Celular BR: DDD (2) + 9 + 8 dígitos (11 no total). Evita registrar telefone como código de produto. */
function pareceCelularBr11(d) {
  if (d.length !== 11) return false;
  return /^[1-9]\d9\d{8}$/.test(d);
}

function codigoEUmTelefoneBr(codigoOuTexto) {
  return pareceCelularBr11(normalizarTelefoneBrDigitos(codigoOuTexto));
}

/** Mensagem só com dígitos / formatação de telefone (ex.: 15 99703-4118). */
function mensagemSoDigitosETelefone(texto) {
  const t = (texto || '').trim();
  if (!t) return false;
  if (!/^[\d\s+().\-]+$/.test(t)) return false;
  return pareceCelularBr11(normalizarTelefoneBrDigitos(t));
}

function extrairCodigo(texto = '') {
  const matchComLabel = texto.match(/c[oó]digo[: ]*(\d{3,})/i);
  if (matchComLabel) {
    if (codigoEUmTelefoneBr(matchComLabel[1])) return null;
    return matchComLabel[1];
  }

  // Código numérico solto: 4+ dígitos (ex.: 5468, 012345). Evita 2–3 dígitos soltos (qtd, "10 un").
  const matchNumerico = texto.match(/\b(\d{4,})\b/);
  if (!matchNumerico) return null;
  if (codigoEUmTelefoneBr(matchNumerico[1])) return null;
  return matchNumerico[1];
}

function pushCodigoLista(lista, raw) {
  const s = String(raw || '').trim();
  if (!s || codigoEUmTelefoneBr(s) || s.length < 3) return;
  lista.push(s);
}

/**
 * Vários códigos (lista em linhas, separados por vírgula ou espaço na mesma linha, ou "código X").
 */
function extrairTodosCodigos(texto = '') {
  const ordem = [];
  const linhas = (texto || '').split(/\r?\n/).map(l => l.trim());

  for (const linha of linhas) {
    if (!linha) continue;

    let achouLabel = false;
    for (const m of linha.matchAll(/c[oó]digo[: ]*(\d{3,})/gi)) {
      if (!codigoEUmTelefoneBr(m[1])) {
        pushCodigoLista(ordem, m[1]);
        achouLabel = true;
      }
    }
    if (achouLabel) continue;

    const porVirgula = linha.split(/[,;|]+/).map(p => p.trim()).filter(Boolean);
    let achou = false;
    for (const parte of porVirgula) {
      const tokens = parte.split(/\s+/).filter(Boolean);
      for (const t of tokens) {
        if (/^\d{4,}$/.test(t) && !codigoEUmTelefoneBr(t)) {
          pushCodigoLista(ordem, t);
          achou = true;
        }
      }
    }
    if (achou) continue;

    for (const m of linha.matchAll(/\b(\d{4,})\b/g)) {
      if (!codigoEUmTelefoneBr(m[1])) pushCodigoLista(ordem, m[1]);
    }
  }

  if (ordem.length === 0) {
    const um = extrairCodigo(texto);
    if (um) pushCodigoLista(ordem, um);
  }

  return ordem;
}

/**
 * Texto “extra” da mensagem em lote (ex.: observação após a lista de códigos),
 * excluindo linhas que são só códigos, cabeçalho "Falta" ou linhas que citam algum código (ex.: "40215 qtd 2").
 */
function extrairTextoComplementoLote(texto, codigosExtraidos) {
  if (!codigosExtraidos || codigosExtraidos.length < 2) return '';

  const setCodigos = new Set(codigosExtraidos.map(c => String(c).trim()));
  const linhas = (texto || '').split(/\r?\n/);
  const partes = [];

  function linhaSoCodigos(s) {
    const t = s.trim();
    if (!t || /^falta$/i.test(t)) return true;
    const mLabel = t.match(/^c[oó]digo[: ]*(\d{3,})\s*$/i);
    if (mLabel && setCodigos.has(String(mLabel[1]).trim())) return true;
    const tokens = t.split(/[\s,;|]+/).map(x => x.trim()).filter(Boolean);
    if (!tokens.length) return true;
    return tokens.every(tok => /^\d{4,}$/.test(tok) && setCodigos.has(tok));
  }

  for (const raw of linhas) {
    const t = raw.trim();
    if (!t || linhaSoCodigos(t)) continue;

    const mencionaCodigo = codigosExtraidos.some(c => {
      const esc = String(c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${esc}\\b`).test(t);
    });
    if (mencionaCodigo) continue;

    partes.push(t);
  }

  return partes.join('\n').trim();
}

/** Linha da mensagem onde o código aparece como palavra (evita substring errada). */
function linhaContendoCodigo(textoCompleto, codigo) {
  const linhas = (textoCompleto || '').split(/\r?\n/);
  const esc = String(codigo).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${esc}\\b`);
  return linhas.find(l => re.test(l)) || null;
}

/** Quantidade gravada na falta (mín. 1 se o colaborador não informar). */
function quantidadeRegistroFalta(q) {
  if (q == null || q === '') return 1;
  const n = Number(q);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(9999, Math.floor(n));
}

/** Exibe quantidade com 2 dígitos quando < 100 (ex.: 01), senão o número inteiro. */
function formatarQtdResposta(q) {
  const v = quantidadeRegistroFalta(q);
  return v < 100 ? String(v).padStart(2, '0') : String(v);
}

/** Uma linha — mesmo formato da confirmação “Falta registrada!” (WhatsApp). */
function formatarLinhaFaltaWhatsApp(f) {
  const qtdTxt = formatarQtdResposta(f.quantidade);
  const descFonte =
    f.produto?.DESCRICAO != null ? f.produto.DESCRICAO : f.descricao != null ? f.descricao : 'N/A';
  const desc = String(descFonte)
    .replace(/\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `✅ Falta registrada! Qtd: ${qtdTxt} - Código ${f.codigo} - 📝 Descrição: ${desc}`;
}

/** Grava falta(s) no armazenamento e actualiza cache em memória. */
async function persistirNovasFaltas(novas) {
  if (!novas.length) return;
  await adicionarFaltas(novas);
  faltas.push(...novas);
  agendarSnapshotsAposRegisto(novas);
}

async function avisarFalhaAoSalvar(message, err) {
  console.error('❌ Falha ao gravar falta(s):', err.message || err);
  try {
    await message.reply(
      '❌ *Não foi possível salvar a falta no banco.*\n\n' +
        `Motivo: ${String(err.message || err).slice(0, 300)}\n\n` +
        'Avise o suporte ou tente novamente em instantes.'
    );
  } catch (e2) {
    console.error('❌ Falha ao avisar grupo sobre erro de gravação:', e2.message || e2);
  }
}

/** Uma linha — confirmação no WhatsApp após registrar. */
function formatarLinhaConfirmacaoFalta(r) {
  return formatarLinhaFaltaWhatsApp({
    codigo: r.codigo,
    quantidade: r.quantidade,
    produto: r.produto
  });
}

const RESPOSTA_LIMITE_CHARS = 3800;

/**
 * Confirma 1 ou vários registros no chat (uma linha por item; quebra em várias mensagens se necessário).
 */
async function enviarConfirmacaoRegistros(message, itens) {
  if (!itens || itens.length === 0) return;

  const linhas = itens.map(r => formatarLinhaConfirmacaoFalta(r));
  let buf = '';
  for (const linha of linhas) {
    const add = buf ? `\n${linha}` : linha;
    if (buf.length + add.length > RESPOSTA_LIMITE_CHARS && buf) {
      await message.reply(buf);
      buf = linha;
    } else {
      buf += add;
    }
  }
  if (buf) await message.reply(buf);
}

client.on('qr', qr => qrcode.generate(qr, { small: true }));

client.on('auth_failure', msg => {
  console.error('❌ WhatsApp auth_failure:', msg);
});

client.on('disconnected', reason => {
  console.error('❌ WhatsApp desconectado:', reason);
  agendarReconexaoWhatsApp('disconnected');
});

function marcarAtividadeBot() {
  ultimaAtividadeBot = Date.now();
}

function agendarReconexaoWhatsApp(motivo) {
  if (reiniciandoWhatsApp) return;
  reiniciandoWhatsApp = true;
  const seg = Math.max(3, parseInt(process.env.BOT_WA_RECONNECT_SEC || '10', 10));
  console.log(`🔄 Reconexão WhatsApp em ${seg}s (${motivo})…`);
  setTimeout(async () => {
    try {
      await client.destroy();
    } catch (e) {
      console.warn('⚠️ destroy WhatsApp:', e.message || e);
    }
    reiniciandoWhatsApp = false;
    client.initialize();
  }, seg * 1000);
}

function iniciarWatchdogWhatsApp() {
  const intervaloMs = Math.max(
    60_000,
    parseInt(process.env.BOT_HEALTH_INTERVAL_MS || '180000', 10)
  );
  setInterval(async () => {
    if (reiniciandoWhatsApp) return;
    try {
      const state = await client.getState();
      if (state !== 'CONNECTED') {
        console.warn(`⚠️ Watchdog: estado=${state} (esperado CONNECTED)`);
        agendarReconexaoWhatsApp(`watchdog:${state}`);
        return;
      }
      const page = client.pupPage;
      if (page && typeof page.isClosed === 'function' && page.isClosed()) {
        console.warn('⚠️ Watchdog: página Puppeteer fechada');
        agendarReconexaoWhatsApp('puppeteer-closed');
      }
    } catch (e) {
      console.warn('⚠️ Watchdog:', e.message || e);
      agendarReconexaoWhatsApp('watchdog-erro');
    }
  }, intervaloMs);
  console.log(`🩺 Watchdog WhatsApp: a cada ${Math.round(intervaloMs / 1000)}s`);
}

client.on('ready', async () => {
  marcarAtividadeBot();
  console.log('✅ Bot conectado!');
  console.log('📌 Grupos monitorados:', GRUPOS_MONITORADOS.length > 0 ? GRUPOS_MONITORADOS.join(', ') : 'nenhum');

  try {
    faltas = await carregar();
  } catch (e) {
    console.error('❌ Falha ao carregar faltas:', e.message || e);
    faltas = [];
  }
  console.log(`📦 Histórico carregado: ${faltas.length}`);

  console.log(
    '📊 Relatórios: comando RELATORIO (dia), RELATORIO SEMANAL, ou pelo portal web (sem envio automático no grupo).'
  );

  await testarConexao();
  try {
    await testarConexaoPostgres();
    reprocessarSnapshotsPendentes().catch(e => {
      console.warn('⚠️ Snapshot BG pendente:', e.message || e);
    });
  } catch (e) {
    console.warn('⚠️ PostgreSQL (faltas):', e.message || e);
  }
  iniciarApiInternaRelatorio();
  iniciarWatchdogWhatsApp();
});

client.on('message', async message => {
  marcarAtividadeBot();
  try {
    const chat = await message.getChat();

    if (!chat.isGroup) return;
    if (GRUPOS_MONITORADOS.length === 0) return;

    const grupoId = chat.id._serialized;
    if (!GRUPOS_MONITORADOS.includes(grupoId)) {
      if (envBool(process.env.BOT_LOG_GRUPO_IGNORADO)) {
        console.log(
          `ℹ️ Grupo ignorado (não está em GRUPO_IDS): ${chat.name || '?'} — ${grupoId}`
        );
      }
      return;
    }

    const texto = message.body || '';
    const cmd = texto.trim().toUpperCase();
    const emp = empresaDoGrupo(grupoId);
    const lojaLog = normalizarLojaIdConfig(emp || '001');

    // 📊 Comandos de relatório
    if (cmd === 'RELATORIO') {
      console.log(`📊 RELATORIO dia — ${chat.name} (${lojaLog})`);
      await enviarRelatorio(grupoId, 'dia');
      return;
    }

    if (cmd === 'RELATORIO SEMANAL' || cmd === 'RELATORIO SEMANA') {
      console.log(`📊 RELATORIO semana — ${chat.name} (${lojaLog})`);
      await enviarRelatorio(grupoId, 'semana');
      return;
    }

    if (cmd === 'RELATORIO GERAL' || cmd === 'EXPORTAR EXCEL') {
      console.log(`📊 RELATORIO geral — ${chat.name} (${lojaLog})`);
      await enviarRelatorio(grupoId, 'geral');
      return;
    }

    // 📸 Verifica se é uma imagem
    if (message.hasMedia && message.type === 'image') {
      console.log(`📸 Imagem — ${chat.name} (${lojaLog})`);
      await processarImagem(message, chat);
      return;
    }

    // 💬 Verifica se é uma resposta a um pedido de código do BOT
    if (message.hasQuotedMsg) {
      const quoted = await message.getQuotedMessage();
      if (quoted.fromMe && aguardandoCodigo[quoted.id._serialized]) {
        console.log(`💬 Resposta código — ${chat.name} (${lojaLog})`);
        await processarRespostaCodigo(message, quoted.id._serialized);
        return;
      }
    }

    // 📝 Mensagem de texto normal
    const codigosDbg = extrairTodosCodigos(texto);
    if (codigosDbg.length > 0) {
      console.log(
        `📩 Texto c/ código — ${chat.name} (${lojaLog}) emp=${emp ?? '?'}` +
          ` códigos=${codigosDbg.join(',')}`
      );
    }
    await processarMensagem(message);
  } catch (err) {
    console.error('❌ Erro ao processar mensagem WhatsApp:', err.message || err);
    try {
      await message.reply(
        '❌ *Erro interno ao processar a mensagem.*\n\nTente novamente em instantes ou avise o suporte.'
      );
    } catch (_) {
      /* ignore */
    }
  }
});

function envBool(v) {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

/**
 * 🔍 Busca produto no banco e retorna info formatada + dados para registro
 * @param {string} codigo
 * @param {string|null} [empresaGrupo] — código da empresa do grupo (config GRUPOS); se null, estoque de todas as lojas
 */
async function consultarProdutoBanco(codigo, empresaGrupo = null) {
  const lojaCd = String(process.env.DB_LOJA_ESTOQUE_CD || '006')
    .replace(/\D/g, '')
    .padStart(3, '0');
  const produto = await buscarProduto(codigo);
  const empresaFiltro =
    empresaGrupo != null && String(empresaGrupo).trim() !== ''
      ? lojaIdParaErp(empresaGrupo)
      : null;

  let estoquesPromise;
  if (empresaFiltro) {
    estoquesPromise = buscarEstoqueEmpresa(codigo, empresaFiltro).then(um => (um ? [um] : []));
  } else {
    estoquesPromise = buscarEstoque(codigo);
  }

  const [estoques, estoqueCd] = await Promise.all([
    estoquesPromise,
    buscarEstoqueEmpresa(codigo, lojaCd)
  ]);

  const msgInfo = formatarInfoProduto(produto, estoques, { empresaFiltro });

  return { produto, estoques, estoqueCd: estoqueCd || null, msgInfo };
}

// 📸 Processa mensagens com imagem
async function processarImagem(message, chat) {
  const legenda = message.body || '';
  const usuario = message._data?.notifyName || 'Desconhecido';

  const codigosLegenda = extrairTodosCodigos(legenda);

  if (codigosLegenda.length > 0) {
    await validarFalta(legenda);
    const empresaGrupo = empresaDoGrupo(chat.id._serialized);
    const lojaId = normalizarLojaIdConfig(empresaGrupo || '001');
    const grupoId = chat.id._serialized;
    const agora = new Date();
    const itens = [];
    const novasFaltas = [];
    const naoEncontrados = [];
    const obsComumLegenda =
      codigosLegenda.length > 1 ? extrairTextoComplementoLote(legenda, codigosLegenda) : '';

    for (const codigo of codigosLegenda) {
      if (codigoEUmTelefoneBr(codigo)) {
        naoEncontrados.push(`${codigo} (parece telefone)`);
        continue;
      }

      const { produto, estoques, estoqueCd, msgInfo } = await consultarProdutoBanco(codigo, empresaGrupo);
      if (!produto) {
        naoEncontrados.push(codigo);
        continue;
      }

      const linhaCod = linhaContendoCodigo(legenda, codigo);
      let quantidade = linhaCod ? extrairQuantidade(linhaCod) : null;
      if (quantidade == null && codigosLegenda.length === 1) {
        quantidade = extrairQuantidade(legenda);
      }

      let obs;
      if (codigosLegenda.length === 1) {
        obs = legenda;
      } else {
        const partes = [linhaCod || codigo];
        if (obsComumLegenda) partes.push(obsComumLegenda);
        obs = partes.join(' | ');
      }
      obs = `[foto] ${obs}`;
      const qSalva = quantidadeRegistroFalta(quantidade);

      const faltaEnriquecida = enriquecerFaltaRapida(
        {
          codigo,
          descricao: produto.DESCRICAO,
          usuario,
          data: agora,
          observacao: obs,
          grupoId,
          lojaId,
          lojaNome: nomeEmpresa(lojaId),
          quantidade: qSalva
        },
        { produto, estoqueLoja: estoques[0] || null, estoqueCd: estoqueCd || null }
      );
      novasFaltas.push(faltaEnriquecida);
      itens.push({ codigo, produto, msgInfo, quantidade: qSalva });
    }

    if (itens.length === 0) {
      await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
      console.log('📦 Foto+legenda: nenhum código válido no sistema —', naoEncontrados.join(', '));
      return;
    }

    try {
      await persistirNovasFaltas(novasFaltas);
    } catch (e) {
      await avisarFalhaAoSalvar(message, e);
      return;
    }
    await enviarConfirmacaoRegistros(message, itens);
    if (naoEncontrados.length > 0) {
      await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
    }
    console.log('📦 Registrado (foto com legenda):', itens.map(i => i.codigo).join(', '));
    return;
  }

  // ❓ Foto sem código — pede para o colaborador informar
  const resposta = await message.reply(
    `📸 *${usuario}*, vi que você enviou uma foto!\n\n` +
    `Por favor, *responda esta mensagem* com o *código do produto* para que eu possa registrar a falta.\n\n` +
    `Exemplo: *código 12345*`
  );

  // Salva referência para quando o colaborador responder
  aguardandoCodigo[resposta.id._serialized] = {
    usuario,
    data: new Date(),
    chatId: chat.id._serialized,
    observacao: legenda || '(foto sem legenda)'
  };

  // ⏳ Remove da lista após 30 minutos
  setTimeout(() => {
    delete aguardandoCodigo[resposta.id._serialized];
  }, 30 * 60 * 1000);

  console.log(`📸 Foto recebida de ${usuario} — aguardando código`);
}

// 💬 Processa resposta com código ao pedido do BOT
async function processarRespostaCodigo(message, vistoId) {
  const texto = message.body || '';
  const pendente = aguardandoCodigo[vistoId];
  if (!pendente) return;

  const codigos = extrairTodosCodigos(texto);

  if (codigos.length === 0) {
    await message.reply(
      '❌ Não encontrei um código válido. Por favor, envie o *código numérico* do produto.\n\n' +
        'Exemplo: *código 12345* ou uma lista com um código por linha.'
    );
    return;
  }

  const lojaId = normalizarLojaIdConfig(
    pendente.chatId ? empresaDoGrupo(pendente.chatId) || '001' : '001'
  );
  const empresaGrupo = pendente.chatId ? empresaDoGrupo(pendente.chatId) : null;
  const itens = [];
  const novasFaltas = [];
  const naoEncontrados = [];
  const obsComumResposta = codigos.length > 1 ? extrairTextoComplementoLote(texto, codigos) : '';

  for (const codigo of codigos) {
    if (codigoEUmTelefoneBr(codigo)) {
      naoEncontrados.push(`${codigo} (parece telefone)`);
      continue;
    }

    const { produto, estoques, estoqueCd, msgInfo } = await consultarProdutoBanco(codigo, empresaGrupo);

    if (!produto) {
      naoEncontrados.push(codigo);
      continue;
    }

    const linhaCod = linhaContendoCodigo(texto, codigo);
    let quantidade = linhaCod ? extrairQuantidade(linhaCod) : null;
    if (quantidade == null && codigos.length === 1) {
      quantidade = extrairQuantidade(texto);
    }

    let obs = `${pendente.observacao} | Código informado: ${codigo}`;
    if (codigos.length > 1 && obsComumResposta) {
      obs += ` | ${obsComumResposta}`;
    }

    const qSalva = quantidadeRegistroFalta(quantidade);

    const faltaEnriquecida = enriquecerFaltaRapida(
      {
        codigo,
        descricao: produto.DESCRICAO,
        usuario: pendente.usuario,
        data: pendente.data,
        observacao: obs,
        grupoId: pendente.chatId,
        lojaId,
        lojaNome: nomeEmpresa(lojaId),
        quantidade: qSalva
      },
      { produto, estoqueLoja: estoques[0] || null, estoqueCd: estoqueCd || null }
    );
    novasFaltas.push(faltaEnriquecida);
    itens.push({ codigo, produto, msgInfo, quantidade: qSalva });
  }

  if (itens.length === 0) {
    await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
    delete aguardandoCodigo[vistoId];
    return;
  }

  try {
    await persistirNovasFaltas(novasFaltas);
  } catch (e) {
    await avisarFalhaAoSalvar(message, e);
    return;
  }
  await enviarConfirmacaoRegistros(message, itens);

  if (naoEncontrados.length > 0) {
    await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
  }

  console.log('📦 Registrado (foto + resposta):', itens.map(i => i.codigo).join(', '));

  delete aguardandoCodigo[vistoId];
}

// 📝 Processa mensagens de texto normais
async function processarMensagem(message) {
  const texto = message.body;
  if (!texto || texto.length < 4) return;

  const resultadoIA = await validarFalta(texto);
  const codigos = extrairTodosCodigos(texto);

  if (codigos.length === 0) {
    if (mensagemSoDigitosETelefone(texto)) {
      await message.reply(
        '❌ Isso parece um *número de celular* (DDD + 9 dígitos), não um *código de produto*.\n\n' +
          'Envie o código do item (ex.: *código 12345* ou só os números do código).'
      );
    }
    return;
  }

  const chat = await message.getChat();
  const empresaGrupo = empresaDoGrupo(chat.id._serialized);
  const lojaId = normalizarLojaIdConfig(empresaGrupo || '001');
  const usuario = message._data?.notifyName || 'Desconhecido';
  const grupoId = chat.id._serialized;
  const agora = new Date();
  const itens = [];
  const novasFaltas = [];
  const naoEncontrados = [];
  const obsComum = codigos.length > 1 ? extrairTextoComplementoLote(texto, codigos) : '';

  for (const codigo of codigos) {
    if (codigoEUmTelefoneBr(codigo)) {
      naoEncontrados.push(`${codigo} (parece telefone)`);
      continue;
    }

    const { produto, estoques, estoqueCd, msgInfo } = await consultarProdutoBanco(codigo, empresaGrupo);
    if (!produto) {
      naoEncontrados.push(codigo);
      continue;
    }

    const linhaCod = linhaContendoCodigo(texto, codigo);
    let quantidade = linhaCod ? extrairQuantidade(linhaCod) : null;
    if (quantidade == null && codigos.length === 1) {
      quantidade = extrairQuantidade(texto) || resultadoIA.quantidade || null;
    }

    let obs;
    if (codigos.length === 1) {
      obs = texto;
    } else {
      const partes = [linhaCod || codigo];
      if (obsComum) partes.push(obsComum);
      obs = partes.join(' | ');
    }

    const qSalva = quantidadeRegistroFalta(quantidade);

    const faltaEnriquecida = enriquecerFaltaRapida(
      {
        codigo,
        descricao: produto.DESCRICAO,
        usuario,
        data: agora,
        observacao: obs,
        grupoId,
        lojaId,
        lojaNome: nomeEmpresa(lojaId),
        quantidade: qSalva
      },
      { produto, estoqueLoja: estoques[0] || null, estoqueCd: estoqueCd || null }
    );
    novasFaltas.push(faltaEnriquecida);
    itens.push({ codigo, produto, msgInfo, quantidade: qSalva });
  }

  if (itens.length === 0) {
    await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
    return;
  }

  try {
    await persistirNovasFaltas(novasFaltas);
  } catch (e) {
    await avisarFalhaAoSalvar(message, e);
    return;
  }
  await enviarConfirmacaoRegistros(message, itens);
  if (naoEncontrados.length > 0) {
    await message.reply(mensagemCodigoNaoEncontradoRevisar(naoEncontrados));
  }
  console.log('📦 Registrado:', itens.map(i => i.codigo).join(', '));
}

function formatarDataHoraRelatorio(d) {
  try {
    return new Date(d).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return String(d);
  }
}

/** Corpo do relatório: `linhasCompactas` = 1 linha por falta (igual à confirmação no WhatsApp). */
function montarCorpoRelatorioTexto(dadosOrdenados, opts = {}) {
  const { linhasCompactas = false } = opts;
  if (linhasCompactas) {
    return dadosOrdenados.map(f => formatarLinhaFaltaWhatsApp(f)).join('\n');
  }
  return dadosOrdenados
    .map((f, i) => {
      const obsBruta = String(f.observacao || '—')
        .replace(/\n+/g, ' ')
        .trim();
      const obs = limparSufixosObservacaoBot(obsBruta) || '—';
      const desc = String(f.descricao || 'N/A')
        .replace(/\n+/g, ' ')
        .trim();
      return (
        `━━━━━━━━━━━━\n` +
        `*#${i + 1}*\n` +
        `*Código:* ${f.codigo}\n` +
        `*Produto:* ${desc}\n` +
        `*Qtd:* ${formatarQtdResposta(f.quantidade)}\n` +
        `*Usuário:* ${f.usuario || '—'}\n` +
        `*Loja:* ${f.lojaNome || f.lojaId || '—'}\n` +
        `*Data/Hora:* ${formatarDataHoraRelatorio(f.data)}\n` +
        `*Observação:* ${obs || '—'}`
      );
    })
    .join('\n\n');
}

/** WhatsApp ~4096; quebra em blocos sem cortar no meio de preferência. */
function quebrarTextoWhatsApp(texto, limite = 3900) {
  const partes = [];
  let resto = texto;
  while (resto.length > limite) {
    let corte = resto.lastIndexOf('\n\n', limite);
    if (corte < Math.floor(limite * 0.35)) corte = resto.lastIndexOf('\n', limite);
    if (corte < Math.floor(limite * 0.25)) corte = limite;
    partes.push(resto.slice(0, corte).trimEnd());
    resto = resto.slice(corte).trimStart();
  }
  if (resto.length) partes.push(resto);
  return partes;
}

let _relatorioFila = Promise.resolve();

function delayRelatorio(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function enviarRelatorio(chatId, tipo = 'dia') {
  const exec = async () => {
    faltas = await carregar();
    let dados = faltas.filter(f => f.grupoId === chatId);

    if (tipo === 'dia') {
      const hoje = new Date().toDateString();
      dados = dados.filter(f => new Date(f.data).toDateString() === hoje);
    } else if (tipo === 'semana') {
      const limite = new Date();
      limite.setDate(limite.getDate() - 7);
      dados = dados.filter(f => new Date(f.data) >= limite);
    }

    const hojeFmt = new Date().toLocaleDateString('pt-BR');

    if (dados.length === 0) {
      let msgVazio;
      if (tipo === 'dia') {
        msgVazio = `📊 *Relatório do dia* (${hojeFmt})\nNenhuma falta registrada neste grupo.`;
      } else if (tipo === 'semana') {
        msgVazio =
          '📊 *Relatório da semana* (últimos 7 dias)\nNenhuma falta registrada neste grupo.';
      } else {
        msgVazio = '📊 *Relatório geral*\nNenhum registro neste grupo.';
      }
      await client.sendMessage(chatId, msgVazio);
      console.log(`📊 Relatório (${tipo}) enviado (vazio) → ${chatId}`);
      return;
    }

    const sorted = [...dados].sort((a, b) => new Date(a.data) - new Date(b.data));

    let titulo;
    if (tipo === 'dia') {
      titulo = `📊 *RELATÓRIO DO DIA* (${hojeFmt})\n*${dados.length}* registro(s) neste grupo.\n\n`;
    } else if (tipo === 'semana') {
      const ini = new Date();
      ini.setDate(ini.getDate() - 7);
      const iniFmt = ini.toLocaleDateString('pt-BR');
      titulo = `📊 *RELATÓRIO DA SEMANA* (${iniFmt} a ${hojeFmt})\n*${dados.length}* registro(s) neste grupo.\n\n`;
    } else {
      titulo = `📊 *RELATÓRIO GERAL*\n*${dados.length}* registro(s) neste grupo.\n\n`;
    }

    const corpo = montarCorpoRelatorioTexto(sorted, {
      linhasCompactas: tipo === 'dia' || tipo === 'semana'
    });
    const textoCompleto = titulo + corpo;
    const blocos = quebrarTextoWhatsApp(textoCompleto, 3900);

    for (let i = 0; i < blocos.length; i++) {
      let trecho = blocos[i];
      if (i === blocos.length - 1) {
        trecho +=
          '\n\n━━━━━━━━\n📎 *Planilha Excel* na mensagem seguinte *(abas Detalhado + Resumo, modelo padrão)*.';
      } else {
        trecho += `\n\n_… continua (${i + 2}/${blocos.length})_`;
      }
      await client.sendMessage(chatId, trecho);
    }

    // Evita enviar o documento no mesmo instante do último bloco de texto (falhas intermitentes no WA Web).
    await delayRelatorio(tipo === 'semana' ? 2500 : 1500);

    const tmp = path.join(
      os.tmpdir(),
      `relatorio-${Date.now()}-${String(chatId).replace(/[^a-z0-9_-]+/gi, '_')}.xlsx`
    );

    try {
      await gerarRelatorio(dados, tmp);
      const media = MessageMedia.fromFilePath(tmp);
      let nomeArquivo;
      if (tipo === 'dia') {
        nomeArquivo = `Faltas_${hojeFmt.replace(/\//g, '-')}.xlsx`;
      } else if (tipo === 'semana') {
        nomeArquivo = `Faltas_semana_${hojeFmt.replace(/\//g, '-')}.xlsx`;
      } else {
        nomeArquivo = `Faltas_geral_${new Date().toISOString().slice(0, 10)}.xlsx`;
      }
      media.filename = nomeArquivo;
      await client.sendMessage(chatId, media, {
        caption:
          '📎 *Excel* — mesmo padrão do arquivo modelo (Detalhado + Resumo).',
        sendMediaAsDocument: true
      });
      console.log(`📊 Relatório (${tipo}) enviado → ${chatId}`);
    } catch (err) {
      const msg = err && err.message ? String(err.message) : String(err);
      console.error(`❌ Relatório (${tipo}) — falha ao gerar/enviar Excel:`, err);
      try {
        await client.sendMessage(
          chatId,
          `❌ *Planilha Excel não enviada*\n\nMotivo: ${msg.slice(0, 500)}`
        );
      } catch (e2) {
        console.error('❌ Falha ao avisar grupo sobre erro do Excel:', e2);
      }
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) {
        /* ignore */
      }
    }
  };

  const p = _relatorioFila.then(exec, exec);
  _relatorioFila = p.catch(() => {});
  return p;
}

function iniciarApiInternaRelatorio() {
  const secret = process.env.BOT_RELATORIO_SECRET;
  const bind = process.env.BOT_INTERNAL_BIND || '127.0.0.1';
  const port = parseInt(process.env.BOT_INTERNAL_PORT || '3020', 10);

  if (!secret) {
    console.warn('⚠️ BOT_RELATORIO_SECRET não definido — disparo de relatório pelo painel desativado.');
    return;
  }

  const app = express();
  app.use(express.json({ limit: '32kb' }));

  app.post('/internal/relatorio', async (req, res) => {
    try {
      if (req.body?.secret !== secret) {
        return res.status(401).json({ error: 'Não autorizado' });
      }
      const { grupoId, tipo: tipoBody } = req.body || {};
      if (!grupoId || typeof grupoId !== 'string') {
        return res.status(400).json({ error: 'grupoId obrigatório' });
      }
      if (!idsGruposMonitorados().includes(grupoId)) {
        return res.status(403).json({ error: 'Grupo não monitorado' });
      }

      const tipo = tipoBody === 'semana' ? 'semana' : 'dia';
      await enviarRelatorio(grupoId, tipo);
      return res.json({ ok: true, grupoId, tipo });
    } catch (err) {
      console.error('❌ /internal/relatorio:', err);
      return res.status(500).json({ error: err.message || 'Erro interno' });
    }
  });

  app.listen(port, bind, () => {
    console.log(`🔌 API interna de relatório: http://${bind}:${port}`);
  });
}

client.initialize();