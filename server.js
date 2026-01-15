// Fuso horário do Brasil — a VPS pode estar noutra região (ex.: Boston/US).
// Definir antes de qualquer Date para que data/hora saiam em São Paulo.
process.env.TZ = process.env.TZ || 'America/Sao_Paulo';

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const { carregarPainel, salvarPainel } = require('./storage');
const { buscarProduto, buscarEstoque, formatarInfoProduto, testarConexao } = require('./database');
const {
  faltasArmazenamentoPostgres,
  obterInfoBanco,
  listarFaltasPaginado
} = require('./postgres');
const {
  enviarRelatorioPorEmail,
  enviarTodosRelatoriosPorEmail,
  obterConfigEmailPainel,
  iniciarAgendamentoEmailRelatorio
} = require('./relatorioEmail');
const { parseListaEmails } = require('./emailDestinatarios');
const { carregar: carregarFaltas } = require('./storage');
const { parseDataISO, filtrarFaltasRelatorio } = require('./relatorioServico');
const { limparSufixosObservacaoBot } = require('./relatorio');
const {
  EMPRESAS,
  nomeEmpresa,
  listarGruposRelatorio,
  empresasGruposMonitorados,
  resumoGruposMonitorados,
  normalizarLojaIdConfig,
  isLojaTeste,
  LOJA_ID_TESTE
} = require('./config');

const app = express();
const PORT = process.env.DASH_PORT || 3001;
const DASH_BIND = process.env.DASH_BIND || '0.0.0.0';
const PUBLIC_HOST = process.env.PUBLIC_HOST || 'localhost';

function enviarErroPainel(res, e, fallbackMsg) {
  if (e && e.code === 'PG_REQUIRED') {
    return res.status(503).json({ error: e.message });
  }
  console.error(e);
  return res.status(500).json({ error: (e && e.message) || fallbackMsg });
}

app.set('trust proxy', 1);

app.use(
  cors({
    origin: true,
    credentials: true
  })
);
app.use(express.json());
app.use(
  session({
    name: 'painel.sid',
    secret: process.env.DASH_SESSION_SECRET || 'defina-DASH_SESSION_SECRET-no-env',
    resave: false,
    saveUninitialized: false,
    cookie: {
      path: '/',
      httpOnly: true,
      secure: process.env.DASH_COOKIE_SECURE === 'true',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    }
  })
);
app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
      if (/\.(css|js)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    }
  })
);

function hashCred(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function credenciaisPainelOk() {
  const u = process.env.DASH_USER;
  const p = process.env.DASH_PASSWORD;
  return typeof u === 'string' && u.length > 0 && typeof p === 'string' && p.length > 0;
}

function requireAuth(req, res, next) {
  if (req.session && req.session.painelAuth === true) return next();
  return res.status(401).json({ error: 'Não autenticado' });
}

// ========= Autenticação painel =========
app.get('/api/me', (req, res) => {
  if (req.session && req.session.painelAuth) return res.json({ ok: true });
  res.status(401).json({ ok: false, error: 'Não autenticado' });
});

app.post('/api/login', (req, res) => {
  if (!credenciaisPainelOk()) {
    return res
      .status(503)
      .json({ error: 'Login não configurado. Defina DASH_USER e DASH_PASSWORD no .env' });
  }
  const user = String(req.body?.user ?? '').trim();
  const pass = String(req.body?.password ?? '');
  const okUser =
    hashCred(user) === hashCred(process.env.DASH_USER) &&
    hashCred(pass) === hashCred(process.env.DASH_PASSWORD);
  if (!okUser) {
    return res.status(401).json({ error: 'Usuário ou senha incorretos' });
  }
  req.session.painelAuth = true;
  req.session.save(err => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: 'Falha ao criar sessão' });
    }
    res.json({ ok: true });
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) console.error(err);
    res.clearCookie('painel.sid', { path: '/' });
    res.json({ ok: true });
  });
});

app.post('/api/faltas/zerar', requireAuth, async (req, res) => {
  try {
    const { escopo, lojaId: lojaRaw } = req.body || {};
    let dados = await carregarPainel();
    let removidos = 0;

    if (escopo === 'tudo') {
      removidos = dados.length;
      dados = [];
    } else if (escopo === 'loja') {
      const id = normalizarLojaIdConfig(lojaRaw);
      if (!EMPRESAS[id]) {
        return res.status(400).json({ error: 'lojaId inválido ou loja inexistente' });
      }
      const antes = dados.length;
      dados = dados.filter(f => {
        if (id === LOJA_ID_TESTE) {
          return !isLojaTeste(f.lojaId, f.lojaNome);
        }
        return normalizarLojaIdConfig(f.lojaId) !== id;
      });
      removidos = antes - dados.length;
    } else {
      return res.status(400).json({ error: 'Use escopo "tudo" ou "loja" (com lojaId)' });
    }

    await salvarPainel(dados);

    res.json({ ok: true, removidos, restantes: dados.length });
  } catch (e) {
    enviarErroPainel(res, e, 'Falha ao zerar dados');
  }
});

// ==================== API ENDPOINTS ====================

/**
 * GET /api/stats — Estatísticas gerais do dashboard
 */
app.get('/api/stats', requireAuth, async (req, res) => {
  try {
    const { periodo, loja } = req.query;
    let dados = await carregarPainel();

  // Filtrar por loja se houver
  if (loja && loja !== 'todas') {
    dados = dados.filter(f => f.lojaId === loja);
  }

  // Filtrar por período
  let dadosPeriodo = [...dados];
  if (periodo === 'hoje') {
    const hoje = new Date().toDateString();
    dadosPeriodo = dados.filter(f => new Date(f.data).toDateString() === hoje);
  } else if (periodo === 'semana') {
    const semana = new Date();
    semana.setDate(semana.getDate() - 7);
    dadosPeriodo = dados.filter(f => new Date(f.data) >= semana);
  } else if (periodo === 'quinzenal') {
    const quinzena = new Date();
    quinzena.setDate(quinzena.getDate() - 15);
    dadosPeriodo = dados.filter(f => new Date(f.data) >= quinzena);
  } else if (periodo === 'mes') {
    const mes = new Date();
    mes.setDate(mes.getDate() - 30);
    dadosPeriodo = dados.filter(f => new Date(f.data) >= mes);
  }

  const hojeStr = new Date().toDateString();
  const faltasHoje = dados.filter(f => new Date(f.data).toDateString() === hojeStr);

  // Top produtos (mais faltantes) no período
  const contagem = {};
  dadosPeriodo.forEach(f => {
    contagem[f.codigo] = (contagem[f.codigo] || 0) + 1;
  });

  // Faltas por dia (últimos 30 dias com base nos dados filtrados por loja)
  const faltasPorDia = {};
  const agora = new Date();
  for (let i = 29; i >= 0; i--) {
    const dia = new Date(agora);
    dia.setDate(dia.getDate() - i);
    const key = dia.toISOString().split('T')[0];
    faltasPorDia[key] = 0;
  }
  dados.forEach(f => {
    const key = new Date(f.data).toISOString().split('T')[0];
    if (faltasPorDia[key] !== undefined) {
      faltasPorDia[key]++;
    }
  });

  // Produtos únicos no período
  const produtosUnicos = new Set(dadosPeriodo.map(f => f.codigo)).size;

  const monitoramento = resumoGruposMonitorados();
  res.json({
    totalFaltas: dadosPeriodo.length,
    faltasHoje: faltasHoje.length,
    produtosUnicos,
    faltasPorDia,
    gruposMonitorados: monitoramento.gruposWhatsApp,
    lojasOperacionais: monitoramento.lojasOperacionais,
    gruposTeste: monitoramento.gruposTeste,
    monitoramento
  });
  } catch (e) {
    enviarErroPainel(res, e, 'Falha ao carregar estatísticas');
  }
});

/**
 * GET /api/faltas — Todas as faltas (com filtros opcionais)
 */
app.get('/api/faltas', requireAuth, async (req, res) => {
  try {
    const faltas = await carregarPainel();
  const { periodo, loja, codigo } = req.query;

  let resultado = [...faltas];

  // Filtrar por período
  if (periodo === 'hoje') {
    const hoje = new Date().toDateString();
    resultado = resultado.filter(f => new Date(f.data).toDateString() === hoje);
  } else if (periodo === 'semana') {
    const semana = new Date();
    semana.setDate(semana.getDate() - 7);
    resultado = resultado.filter(f => new Date(f.data) >= semana);
  } else if (periodo === 'quinzenal') {
    const quinzena = new Date();
    quinzena.setDate(quinzena.getDate() - 15);
    resultado = resultado.filter(f => new Date(f.data) >= quinzena);
  } else if (periodo === 'mes') {
    const mes = new Date();
    mes.setDate(mes.getDate() - 30);
    resultado = resultado.filter(f => new Date(f.data) >= mes);
  }

  // Filtrar por loja
  if (loja && loja !== 'todas') {
    resultado = resultado.filter(f => f.lojaId === loja);
  }

  // Filtrar por código
  if (codigo) {
    resultado = resultado.filter(f => f.codigo === codigo);
  }

  // Ordenar por data decrescente
  resultado.sort((a, b) => new Date(b.data) - new Date(a.data));

  res.json(
    resultado.map(f => ({
      ...f,
      observacao: limparSufixosObservacaoBot(f.observacao) || '—'
    }))
  );
  } catch (e) {
    enviarErroPainel(res, e, 'Falha ao listar faltas');
  }
});

/**
 * GET /api/ranking — Ranking dos produtos mais faltantes
 */
app.get('/api/ranking', requireAuth, async (req, res) => {
  try {
    const faltas = await carregarPainel();
  const { periodo, loja } = req.query;

  let dados = [...faltas];

  if (loja && loja !== 'todas') {
    dados = dados.filter(f => f.lojaId === loja);
  }

  if (periodo === 'hoje') {
    const hoje = new Date().toDateString();
    dados = dados.filter(f => new Date(f.data).toDateString() === hoje);
  } else if (periodo === 'semana') {
    const semana = new Date();
    semana.setDate(semana.getDate() - 7);
    dados = dados.filter(f => new Date(f.data) >= semana);
  } else if (periodo === 'quinzenal') {
    const quinzena = new Date();
    quinzena.setDate(quinzena.getDate() - 15);
    dados = dados.filter(f => new Date(f.data) >= quinzena);
  } else if (periodo === 'mes') {
    const mes = new Date();
    mes.setDate(mes.getDate() - 30);
    dados = dados.filter(f => new Date(f.data) >= mes);
  }

  const contagem = {};
  dados.forEach(f => {
    if (!contagem[f.codigo]) {
      contagem[f.codigo] = {
        codigo: f.codigo,
        descricao: f.descricao || 'N/A',
        qtd: 0,
        ultimaData: f.data
      };
    }
    contagem[f.codigo].qtd++;
    if (new Date(f.data) > new Date(contagem[f.codigo].ultimaData)) {
      contagem[f.codigo].ultimaData = f.data;
    }
  });

  const ranking = Object.values(contagem).sort((a, b) => b.qtd - a.qtd);

  res.json(ranking);
  } catch (e) {
    enviarErroPainel(res, e, 'Falha ao carregar ranking');
  }
});

/**
 * GET /api/produto/:codigo — Info do produto + estoque
 */
app.get('/api/produto/:codigo', requireAuth, async (req, res) => {
  const { codigo } = req.params;

  const produto = await buscarProduto(codigo);
  const estoques = await buscarEstoque(codigo);

  if (!produto) {
    return res.status(404).json({ error: 'Produto não encontrado' });
  }

  // Enriquecer estoque com nome da empresa
  const estoquesEnriquecidos = estoques.map(e => ({
    ...e,
    nomeEmpresa: nomeEmpresa(e.EMPRESA)
  }));

  res.json({ produto, estoques: estoquesEnriquecidos });
});

/**
 * GET /api/empresas — Lista de empresas
 */
app.get('/api/empresas', requireAuth, (req, res) => {
  res.json(empresasGruposMonitorados());
});

/**
 * GET /api/health — Status do sistema
 */
app.get('/api/health', async (req, res) => {
  const dbOk = await testarConexao();
  let postgres = 'desativado';
  if (faltasArmazenamentoPostgres()) {
    try {
      await obterInfoBanco();
      postgres = 'conectado';
    } catch {
      postgres = 'erro';
    }
  }
  res.json({
    status: 'online',
    database: dbOk ? 'conectado' : 'desconectado',
    postgres,
    armazenamentoFaltas: faltasArmazenamentoPostgres() ? 'postgresql' : 'arquivo',
    timestamp: new Date().toISOString()
  });
});

/**
 * GET /api/banco/info — Resumo PostgreSQL (faltas)
 */
app.get('/api/banco/info', requireAuth, async (req, res) => {
  try {
    const info = await obterInfoBanco();
    if (!info.ativo) {
      return res.status(503).json({
        ...info,
        error:
          'PostgreSQL obrigatório para o painel. Defina BOT_PG_ENABLED=1 no .env e reinicie o serviço.',
        estatisticas: { total: 0 }
      });
    }
    res.json(info);
  } catch (e) {
    enviarErroPainel(res, e, 'Falha ao consultar banco');
  }
});

/**
 * GET /api/banco/faltas — Registos paginados da tabela faltas
 * Query: limit, offset, loja, busca
 */
app.get('/api/banco/faltas', requireAuth, async (req, res) => {
  try {
    if (!faltasArmazenamentoPostgres()) {
      return res.status(503).json({
        error:
          'PostgreSQL obrigatório para o painel. Defina BOT_PG_ENABLED=1 no .env e reinicie o serviço.',
        armazenamento: 'indisponivel'
      });
    }

    const result = await listarFaltasPaginado({
      limit: req.query.limit,
      offset: req.query.offset,
      loja: req.query.loja,
      busca: req.query.busca
    });
    res.json({ ...result, armazenamento: 'postgresql' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || 'Falha ao listar registros' });
  }
});

/**
 * GET /api/relatorio-email/config — Destinatários e agendamento
 */
app.get('/api/relatorio-email/config', requireAuth, (req, res) => {
  try {
    res.json(obterConfigEmailPainel());
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Falha ao ler configuração de e-mail' });
  }
});

function validarPeriodoRelatorio(body) {
  const temDe = body?.dataDe != null && String(body.dataDe).trim() !== '';
  const temAte = body?.dataAte != null && String(body.dataAte).trim() !== '';
  if (!temDe && !temAte) return { dataDe: null, dataAte: null };
  const dataDe = parseDataISO(body.dataDe);
  const dataAte = parseDataISO(body.dataAte);
  if (!dataDe || !dataAte) {
    return { error: 'Informe data inicial e final válidas (AAAA-MM-DD).' };
  }
  if (dataDe > dataAte) {
    return { error: 'A data inicial não pode ser posterior à data final.' };
  }
  const diff =
    (Date.parse(`${dataAte}T12:00:00Z`) - Date.parse(`${dataDe}T12:00:00Z`)) /
    86400000;
  if (diff > 366) {
    return { error: 'Período máximo: 366 dias.' };
  }
  return { dataDe, dataAte };
}

function resolverLojaIdRelatorio(loja) {
  if (!loja || loja === 'todas') return 'todas';
  const lojaId = normalizarLojaIdConfig(loja);
  if (lojaId === LOJA_ID_TESTE) return LOJA_ID_TESTE;
  if (!EMPRESAS[lojaId]) return null;
  return lojaId;
}

/**
 * GET /api/relatorio-email/contagem — Pré-visualiza quantos registos entram no período
 * Query: loja, dataDe, dataAte (obrigatórios para período customizado)
 */
app.get('/api/relatorio-email/contagem', requireAuth, async (req, res) => {
  try {
    const periodo = validarPeriodoRelatorio(req.query);
    if (periodo.error) return res.status(400).json({ error: periodo.error });

    const lojaId = resolverLojaIdRelatorio(req.query.loja);
    if (req.query.loja && lojaId == null) {
      return res.status(400).json({ error: 'loja inválida' });
    }

    const todas = await carregarFaltas();
    const dados = filtrarFaltasRelatorio(todas, {
      tipo: 'dia',
      lojaId: lojaId === 'todas' ? null : lojaId,
      excluirLojasTeste: lojaId !== LOJA_ID_TESTE,
      dataDe: periodo.dataDe,
      dataAte: periodo.dataAte
    });

    res.json({
      total: dados.length,
      lojaId: lojaId || 'todas',
      dataDe: periodo.dataDe,
      dataAte: periodo.dataAte
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || 'Falha ao contar registos' });
  }
});

/**
 * POST /api/relatorio-email/enviar — Envia Excel por e-mail
 * Body: {
 *   tipo?: "dia"|"semana",
 *   loja?: "todas"|"003"|"todos",
 *   modo?: "todos",
 *   emails?: string | string[],
 *   dataDe?: "YYYY-MM-DD",
 *   dataAte?: "YYYY-MM-DD"
 * }
 */
app.post('/api/relatorio-email/enviar', requireAuth, async (req, res) => {
  try {
    const { tipo: tipoBody, loja, modo, emails, destinatarios: destBody } =
      req.body || {};
    const periodo = validarPeriodoRelatorio(req.body);
    if (periodo.error) return res.status(400).json({ error: periodo.error });

    const tipo = tipoBody === 'semana' && !periodo.dataDe ? 'semana' : 'dia';
    const destinatarios = parseListaEmails(emails ?? destBody);
    const optsBase = {
      tipo,
      dataDe: periodo.dataDe,
      dataAte: periodo.dataAte,
      destinatarios: destinatarios.length ? destinatarios : undefined
    };

    if (loja === 'todos' || modo === 'todos') {
      if (periodo.dataDe) {
        return res.status(400).json({
          error:
            'Plano completo (todos) não suporta período customizado. Envie loja a loja ou use os botões rápidos.'
        });
      }
      const result = await enviarTodosRelatoriosPorEmail({ tipo });
      return res.json(result);
    }

    const lojaId = resolverLojaIdRelatorio(loja);
    if (loja != null && loja !== '' && lojaId == null) {
      return res.status(400).json({ error: 'loja inválida' });
    }

    const result = await enviarRelatorioPorEmail({
      ...optsBase,
      lojaId: lojaId || 'todas'
    });
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || 'Falha ao enviar e-mail' });
  }
});

/**
 * GET /api/whatsapp-grupos-relatorio — Grupos mapeados em config (botão por loja no painel)
 */
app.get('/api/whatsapp-grupos-relatorio', requireAuth, (req, res) => {
  try {
    res.json(listarGruposRelatorio());
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Falha ao listar grupos' });
  }
});

/**
 * POST /api/disparar-relatorio-whatsapp — Envia relatório no grupo (via bot).
 * Body: { grupoId, tipo?: "dia" | "semana" } (padrão: dia)
 */
app.post('/api/disparar-relatorio-whatsapp', requireAuth, async (req, res) => {
  const { grupoId, tipo: tipoBody } = req.body || {};
  if (!grupoId || typeof grupoId !== 'string') {
    return res.status(400).json({ error: 'grupoId obrigatório' });
  }

  const tipo = tipoBody === 'semana' ? 'semana' : 'dia';

  const permitidos = new Set(listarGruposRelatorio().map(g => g.grupoId));
  if (!permitidos.has(grupoId)) {
    return res.status(403).json({ error: 'Grupo não permitido' });
  }

  const secret = process.env.BOT_RELATORIO_SECRET;
  const base = (process.env.BOT_INTERNAL_URL || 'http://127.0.0.1:3020').replace(/\/$/, '');

  if (!secret) {
    return res.status(503).json({ error: 'BOT_RELATORIO_SECRET não configurado' });
  }

  // Semanal: mais linhas + consultas ao MySQL no Excel — precisa de mais tempo que o painel aguarda.
  const timeoutMs =
    tipo === 'semana'
      ? parseInt(process.env.BOT_RELATORIO_TIMEOUT_SEMANA_MS || '300000', 10)
      : parseInt(process.env.BOT_RELATORIO_TIMEOUT_DIA_MS || '120000', 10);

  const ac = new AbortController();
  const tid = setTimeout(() => ac.abort(), timeoutMs);

  try {
    const r = await fetch(`${base}/internal/relatorio`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, grupoId, tipo }),
      signal: ac.signal
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      return res.status(r.status).json({ error: j.error || 'O bot recusou ou falhou' });
    }
    res.json({ ok: true, ...j });
  } catch (e) {
    console.error(e);
    const msg =
      e.name === 'AbortError'
        ? 'Tempo esgotado ao contatar o bot'
        : e.message || 'Não foi possível contatar o bot (verifique se o index.js está rodando)';
    res.status(502).json({ error: msg });
  } finally {
    clearTimeout(tid);
  }
});

// Rota fallback — serve o dashboard
app.get('/{*splat}', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, DASH_BIND, () => {
  console.log(`📊 Dashboard ouvindo em ${DASH_BIND}:${PORT}`);
  console.log(`📊 Acesso externo: http://${PUBLIC_HOST}:${PORT}`);
  if (!credenciaisPainelOk()) {
    console.warn('⚠️ Painel: defina DASH_USER e DASH_PASSWORD no .env para permitir login.');
  }
  iniciarAgendamentoEmailRelatorio();
});

module.exports = app;
