/* ============================================
   BOT FALTAS — DASHBOARD
   ============================================ */

const API = window.location.origin;

function showLoginOverlay() {
  const el = document.getElementById('loginOverlay');
  if (el) el.classList.add('active');
}

function hideLoginOverlay() {
  const el = document.getElementById('loginOverlay');
  if (el) el.classList.remove('active');
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, { credentials: 'include', ...options });
  if (res.status === 401) {
    showLoginOverlay();
    throw new Error('Não autenticado');
  }
  return res;
}

let _relatorioEmailCfgCache = null;
let _relatorioEmailCfgCacheAt = 0;
const RELATORIO_EMAIL_CACHE_MS = 20000;
let _relatorioEmailLoadSeq = 0;

async function fetchRelatorioEmailConfig(force = false) {
  if (
    !force &&
    _relatorioEmailCfgCache &&
    Date.now() - _relatorioEmailCfgCacheAt < RELATORIO_EMAIL_CACHE_MS
  ) {
    return _relatorioEmailCfgCache;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await apiFetch(`${API}/api/relatorio-email/config`, { signal: ctrl.signal });
    const cfg = await res.json();
    if (!res.ok) throw new Error(cfg.error || 'Erro ao carregar');
    _relatorioEmailCfgCache = cfg;
    _relatorioEmailCfgCacheAt = Date.now();
    return cfg;
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error('Tempo esgotado ao contactar o servidor (10s)');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function checkSession() {
  try {
    const r = await fetch(`${API}/api/me`, { credentials: 'include' });
    return r.ok;
  } catch {
    return false;
  }
}

async function bootstrapPainel() {
  await loadEmpresas();
  hideLoginOverlay();
  checkHealth();
  await loadDashboard();
}

function initLoginUI() {
  const form = document.getElementById('loginForm');
  const err = document.getElementById('loginErr');
  if (!form) return;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.style.display = 'none';
    const user = document.getElementById('loginUser').value.trim();
    const password = document.getElementById('loginPass').value;
    try {
      const r = await fetch(`${API}/api/login`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user, password })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        err.textContent = data.error || 'Falha no login';
        err.style.display = 'block';
        return;
      }
      await bootstrapPainel();
    } catch {
      err.textContent = 'Erro de rede ao entrar.';
      err.style.display = 'block';
    }
  });

  const btnOut = document.getElementById('btnLogout');
  if (btnOut) {
    btnOut.addEventListener('click', async () => {
      try {
        await fetch(`${API}/api/logout`, { method: 'POST', credentials: 'include' });
      } catch (_) {
        /* ignore */
      }
      location.reload();
    });
  }
}

function setManutencaoStatus(msg, tipo) {
  const el = document.getElementById('manutencaoStatusMsg');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    el.className = 'relatorio-status-msg';
    return;
  }
  el.style.display = 'block';
  el.textContent = msg;
  el.className = `relatorio-status-msg ${tipo === 'ok' ? 'ok' : 'err'}`;
}

function renderManutencaoLojas() {
  const wrap = document.getElementById('manutencaoLojasGrid');
  const sel = document.getElementById('filterLoja');
  if (!wrap || !sel) return;

  const opts = Array.from(sel.options).filter(o => o.value !== 'todas');
  if (opts.length === 0) {
    wrap.innerHTML = '<p class="relatorio-loading">Nenhuma loja no filtro.</p>';
    return;
  }

  wrap.innerHTML = `<div class="relatorio-grupos-grid">${opts
    .map(
      o => `
    <div class="relatorio-grupo-card">
      <h4>${escapeHtml(o.textContent)}</h4>
      <span class="sub">Código empresa: ${escapeHtml(o.value)}</span>
      <button type="button" class="btn-zerar-loja" data-loja-id="${escapeHtml(o.value)}">
        <span class="material-icons-round" style="font-size:18px;">delete_outline</span>
        Zerar faltas desta loja
      </button>
    </div>`
    )
    .join('')}</div>`;

  wrap.querySelectorAll('.btn-zerar-loja').forEach(btn => {
    btn.addEventListener('click', () => zerarFaltasLoja(btn.dataset.lojaId, btn));
  });
}

function initManutencao() {
  const btnTudo = document.getElementById('btnZerarTodasFaltas');
  if (btnTudo) {
    btnTudo.addEventListener('click', () => zerarFaltasTodas(btnTudo));
  }
}

async function zerarFaltasTodas(btn) {
  if (
    !confirm(
      'Apagar TODAS as faltas de TODAS as lojas? Esta ação não pode ser desfeita.'
    )
  ) {
    return;
  }
  setManutencaoStatus('', null);
  btn.disabled = true;
  try {
    const r = await apiFetch(`${API}/api/faltas/zerar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ escopo: 'tudo' })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Erro');
    setManutencaoStatus(`Removidos ${data.removidos} registro(s). Restantes: ${data.restantes}.`, 'ok');
    loadDashboard();
    if (document.getElementById('page-faltas').classList.contains('active')) loadFaltas();
    if (document.getElementById('page-ranking').classList.contains('active')) loadRanking();
    if (document.getElementById('page-banco')?.classList.contains('active')) loadBancoDados();
  } catch (e) {
    setManutencaoStatus(e.message || 'Falha ao zerar.', 'err');
  } finally {
    btn.disabled = false;
  }
}

async function zerarFaltasLoja(lojaId, btn) {
  if (!lojaId) return;
  if (!confirm(`Apagar todas as faltas apenas da loja ${lojaId}?`)) return;
  setManutencaoStatus('', null);
  btn.disabled = true;
  try {
    const r = await apiFetch(`${API}/api/faltas/zerar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ escopo: 'loja', lojaId })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Erro');
    setManutencaoStatus(`Loja ${lojaId}: removidos ${data.removidos} registro(s).`, 'ok');
    loadDashboard();
    if (document.getElementById('page-faltas').classList.contains('active')) loadFaltas();
    if (document.getElementById('page-ranking').classList.contains('active')) loadRanking();
    if (document.getElementById('page-banco')?.classList.contains('active')) loadBancoDados();
  } catch (e) {
    setManutencaoStatus(e.message || 'Falha ao zerar.', 'err');
  } finally {
    btn.disabled = false;
  }
}

// State
let chartFaltasDia = null;
let chartTopProdutos = null;
let bancoOffset = 0;
const BANCO_PAGE_SIZE = 50;

// ============================================
// INIT
// ============================================

document.addEventListener('DOMContentLoaded', async () => {
  initNavigation();
  initFilters();
  initConsulta();
  initModal();
  initLoginUI();
  initManutencao();
  initBancoDados();
  updateDate();

  const ok = await checkSession();
  if (!ok) {
    showLoginOverlay();
    return;
  }

  try {
    await bootstrapPainel();
  } catch {
    showLoginOverlay();
  }
});

// ============================================
// NAVIGATION
// ============================================

function initNavigation() {
  const navItems = document.querySelectorAll('.nav-item');
  const pages = document.querySelectorAll('.page');
  const pageTitle = document.getElementById('pageTitle');

  const titles = {
    overview: 'Visão Geral',
    faltas: 'Registro de Faltas',
    ranking: 'Ranking de Produtos',
    consulta: 'Consulta de Produto',
    relatorio: 'Relatório WhatsApp',
    'relatorio-email': 'Relatório E-mail',
    manutencao: 'Manutenção de dados',
    banco: 'Banco de Dados'
  };

  navItems.forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const page = item.dataset.page;

      navItems.forEach(n => n.classList.remove('active'));
      item.classList.add('active');

      pages.forEach(p => p.classList.remove('active'));
      document.getElementById(`page-${page}`).classList.add('active');

      pageTitle.textContent = titles[page] || 'Dashboard';

      // Close sidebar on mobile
      document.getElementById('sidebar').classList.remove('open');

      // Load page-specific data
      if (page === 'faltas') loadFaltas();
      if (page === 'ranking') loadRanking();
      if (page === 'relatorio') loadRelatorioGrupos();
      if (page === 'relatorio-email') loadRelatorioEmailConfig();
      if (page === 'manutencao') renderManutencaoLojas();
      if (page === 'banco') loadBancoDados();
    });
  });

  // Mobile menu toggle
  document.getElementById('menuToggle').addEventListener('click', () => {
    document.getElementById('sidebar').classList.toggle('open');
  });
}

// ============================================
// FILTERS
// ============================================

function initFilters() {
  document.getElementById('filterPeriodo').addEventListener('change', () => {
    loadDashboard();
  });

  document.getElementById('filterLoja').addEventListener('change', () => {
    loadDashboard();
  });

  const searchInput = document.getElementById('searchFaltas');
  let searchTimeout;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => loadFaltas(), 300);
  });
}

function getPeriodo() {
  return document.getElementById('filterPeriodo').value;
}

function getLoja() {
  return document.getElementById('filterLoja').value;
}

async function loadEmpresas() {
  const res = await apiFetch(`${API}/api/empresas`);
  const empresas = await res.json();
  const select = document.getElementById('filterLoja');

  Object.entries(empresas).forEach(([id, nome]) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = nome;
    select.appendChild(option);
  });
}

// ============================================
// DATE
// ============================================

function updateDate() {
  const dateEl = document.getElementById('headerDate');
  const now = new Date();
  dateEl.textContent = now.toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

// ============================================
// HEALTH CHECK
// ============================================

async function checkHealth() {
  const statusEl = document.getElementById('dbStatus');
  try {
    const res = await fetch(`${API}/api/health`);
    const data = await res.json();

    const dot = statusEl.querySelector('.status-dot');
    const text = statusEl.querySelector('span:last-child');

    if (data.database === 'conectado') {
      dot.className = 'status-dot online';
      const pg =
        data.postgres === 'conectado'
          ? ' · PG OK'
          : data.postgres === 'erro'
            ? ' · PG erro'
            : data.armazenamentoFaltas === 'postgresql'
              ? ''
              : '';
      text.textContent = `MySQL OK${pg}`;
    } else {
      dot.className = 'status-dot offline';
      text.textContent = 'MySQL offline';
    }
  } catch {
    const dot = statusEl.querySelector('.status-dot');
    const text = statusEl.querySelector('span:last-child');
    dot.className = 'status-dot offline';
    text.textContent = 'Servidor offline';
  }
}

// ============================================
// DASHBOARD — OVERVIEW
// ============================================

async function loadDashboard() {
  try {
    const periodo = getPeriodo();
    const loja = getLoja();
    const qParams = `?periodo=${periodo}&loja=${loja}`;

    const [statsRes, rankingRes, faltasRes] = await Promise.all([
      apiFetch(`${API}/api/stats${qParams}`),
      apiFetch(`${API}/api/ranking${qParams}`),
      apiFetch(`${API}/api/faltas${qParams}`)
    ]);

    const stats = await statsRes.json();
    const ranking = await rankingRes.json();
    const faltas = await faltasRes.json();

    // Update stat cards
    document.getElementById('statFaltasHoje').textContent = stats.faltasHoje;
    document.getElementById('statTotalFaltas').textContent = stats.totalFaltas;
    document.getElementById('statProdutos').textContent = stats.produtosUnicos;
    const mon = stats.monitoramento || {};
    const nGrupos =
      stats.gruposMonitorados ??
      mon.gruposWhatsApp ??
      stats.lojasOperacionais ??
      0;
    document.getElementById('statLojas').textContent = nGrupos;
    const lojasOp = mon.lojasOperacionais ?? stats.lojasOperacionais ?? 0;
    const gruposTeste = mon.gruposTeste ?? stats.gruposTeste ?? 0;
    const detalheEl = document.getElementById('statLojasDetalhe');
    if (detalheEl) {
      if (gruposTeste > 0) {
        detalheEl.textContent = `${lojasOp} lojas · ${gruposTeste} grupo de teste`;
      } else if (lojasOp > 0) {
        detalheEl.textContent = `${lojasOp} loja(s)`;
      } else {
        detalheEl.textContent = '';
      }
    }

    // Charts
    renderChartFaltasDia(stats.faltasPorDia);
    renderChartTopProdutos(ranking.slice(0, 10));

    // Recent table
    renderRecentTable(faltas.slice(0, 10));

  } catch (err) {
    console.error('Erro ao carregar dashboard:', err);
  }
}

function renderChartFaltasDia(data) {
  const ctx = document.getElementById('chartFaltasDia').getContext('2d');

  if (chartFaltasDia) chartFaltasDia.destroy();

  const labels = Object.keys(data).map(d => {
    const parts = d.split('-');
    return `${parts[2]}/${parts[1]}`;
  });
  const values = Object.values(data);

  chartFaltasDia = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: 'Faltas',
        data: values,
        borderColor: '#6366f1',
        backgroundColor: 'rgba(99, 102, 241, 0.1)',
        borderWidth: 2,
        fill: true,
        tension: 0.4,
        pointRadius: 3,
        pointBackgroundColor: '#6366f1',
        pointBorderColor: '#1e2130',
        pointBorderWidth: 2,
        pointHoverRadius: 6
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#1e2130',
          titleColor: '#f0f1f5',
          bodyColor: '#8b8fa3',
          borderColor: '#2a2d3e',
          borderWidth: 1,
          cornerRadius: 8,
          padding: 12
        }
      },
      scales: {
        x: {
          grid: { color: 'rgba(42, 45, 62, 0.5)', drawBorder: false },
          ticks: { color: '#5c6078', font: { size: 11 }, maxTicksLimit: 10 }
        },
        y: {
          beginAtZero: true,
          grid: { color: 'rgba(42, 45, 62, 0.5)', drawBorder: false },
          ticks: { color: '#5c6078', font: { size: 11 }, stepSize: 1 }
        }
      }
    }
  });
}

function renderChartTopProdutos(ranking) {
  const ctx = document.getElementById('chartTopProdutos').getContext('2d');

  if (chartTopProdutos) chartTopProdutos.destroy();

  const labels = ranking.map(r => r.codigo);
  const values = ranking.map(r => r.qtd);

  const colors = [
    '#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6',
    '#3b82f6', '#6366f1', '#8b5cf6', '#ec4899', '#64748b'
  ];

  chartTopProdutos = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        label: 'Faltas',
        data: values,
        backgroundColor: colors.slice(0, values.length).map(c => c + '33'),
        borderColor: colors.slice(0, values.length),
        borderWidth: 1,
        borderRadius: 6,
        barPercentage: 0.7
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: '#1e2130',
          titleColor: '#f0f1f5',
          bodyColor: '#8b8fa3',
          borderColor: '#2a2d3e',
          borderWidth: 1,
          cornerRadius: 8,
          padding: 12,
          callbacks: {
            title: (items) => {
              const idx = items[0].dataIndex;
              return `${ranking[idx].codigo} — ${ranking[idx].descricao}`;
            }
          }
        }
      },
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: 'rgba(42, 45, 62, 0.5)', drawBorder: false },
          ticks: { color: '#5c6078', font: { size: 11 }, stepSize: 1 }
        },
        y: {
          grid: { display: false },
          ticks: { color: '#8b8fa3', font: { size: 11 } }
        }
      }
    }
  });
}

function renderRecentTable(faltas) {
  const tbody = document.querySelector('#tabelaRecentes tbody');

  if (faltas.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="5">
        <div class="empty-state">
          <span class="material-icons-round">inbox</span>
          <p>Nenhuma falta registrada neste período</p>
        </div>
      </td></tr>`;
    return;
  }

  tbody.innerHTML = faltas.map(f => `
    <tr>
      <td><strong>${f.codigo}</strong></td>
      <td>${f.descricao || 'N/A'}</td>
      <td>${f.usuario}</td>
      <td>${formatDate(f.data)}</td>
      <td><button class="btn-ver" onclick="abrirProduto('${f.codigo}')">Ver Estoque</button></td>
    </tr>
  `).join('');
}

// ============================================
// FALTAS PAGE
// ============================================

async function loadFaltas() {
  const periodo = getPeriodo();
  const loja = getLoja();
  const search = document.getElementById('searchFaltas').value.toLowerCase().trim();

  try {
    const res = await apiFetch(`${API}/api/faltas?periodo=${periodo}&loja=${loja}`);
    let faltas = await res.json();

    if (search) {
      faltas = faltas.filter(f =>
        f.codigo.toLowerCase().includes(search) ||
        (f.descricao || '').toLowerCase().includes(search) ||
        (f.usuario || '').toLowerCase().includes(search)
      );
    }

    document.getElementById('faltasCount').textContent = faltas.length;

    const tbody = document.querySelector('#tabelaFaltas tbody');

    if (faltas.length === 0) {
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <span class="material-icons-round">inbox</span>
            <p>Nenhuma falta encontrada</p>
          </div>
        </td></tr>`;
      return;
    }

    tbody.innerHTML = faltas.map(f => `
      <tr>
        <td><strong>${f.codigo}</strong></td>
        <td>${f.descricao || 'N/A'}</td>
        <td>${f.usuario}</td>
        <td>${formatDate(f.data)}</td>
        <td title="${escapeHtml(f.observacao)}">${truncate(f.observacao, 50)}</td>
        <td><button class="btn-ver" onclick="abrirProduto('${f.codigo}')">Ver Estoque</button></td>
      </tr>
    `).join('');

  } catch (err) {
    console.error('Erro ao carregar faltas:', err);
  }
}

// ============================================
// RANKING PAGE
// ============================================

async function loadRanking() {
  const periodo = getPeriodo();
  const loja = getLoja();

  try {
    const res = await apiFetch(`${API}/api/ranking?periodo=${periodo}&loja=${loja}`);
    const ranking = await res.json();

    const tbody = document.querySelector('#tabelaRanking tbody');

    if (ranking.length === 0) {
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <span class="material-icons-round">emoji_events</span>
            <p>Nenhum dado para o período selecionado</p>
          </div>
        </td></tr>`;
      return;
    }

    tbody.innerHTML = ranking.map((r, i) => `
      <tr>
        <td><strong>${i + 1}º</strong></td>
        <td><strong>${r.codigo}</strong></td>
        <td>${r.descricao || 'N/A'}</td>
        <td><span class="badge">${r.qtd}x</span></td>
        <td>${formatDate(r.ultimaData)}</td>
        <td><button class="btn-ver" onclick="abrirProduto('${r.codigo}')">Ver Estoque</button></td>
      </tr>
    `).join('');

  } catch (err) {
    console.error('Erro ao carregar ranking:', err);
  }
}

// ============================================
// CONSULTA PAGE
// ============================================

function initConsulta() {
  const btn = document.getElementById('btnConsultar');
  const input = document.getElementById('inputCodigo');

  btn.addEventListener('click', () => consultarProduto());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') consultarProduto();
  });
}

async function consultarProduto() {
  const codigo = document.getElementById('inputCodigo').value.trim();
  if (!codigo) return;

  const container = document.getElementById('resultadoConsulta');
  container.style.display = 'block';
  container.innerHTML = '<div class="loading"><div class="spinner"></div> Consultando...</div>';

  try {
    const res = await apiFetch(`${API}/api/produto/${encodeURIComponent(codigo)}`);

    if (!res.ok) {
      container.innerHTML = `
        <div class="empty-state">
          <span class="material-icons-round">search_off</span>
          <p>Produto com código <strong>${codigo}</strong> não encontrado no sistema.</p>
        </div>`;
      return;
    }

    const data = await res.json();
    renderProdutoCard(container, data.produto, data.estoques);

  } catch (err) {
    container.innerHTML = `
      <div class="empty-state">
        <span class="material-icons-round">error</span>
        <p>Erro ao consultar produto. Verifique a conexão.</p>
      </div>`;
  }
}

function renderProdutoCard(container, produto, estoques) {
  container.innerHTML = `
    <div class="produto-card">
      <div class="produto-header">
        <span class="produto-codigo">Código ${produto.CODIGO}</span>
        <h3>${produto.DESCRICAO}</h3>
      </div>
      <div class="produto-details">
        <div class="detail-item">
          <span class="detail-label">Marca</span>
          <span class="detail-value">${produto.MARCA || 'N/A'}</span>
        </div>
        <div class="detail-item">
          <span class="detail-label">Fornecedor</span>
          <span class="detail-value">${produto.FORNECEDOR || 'N/A'}</span>
        </div>
        <div class="detail-item">
          <span class="detail-label">Departamento</span>
          <span class="detail-value">${produto.DEPARTAMENTO || 'N/A'}</span>
        </div>
        <div class="detail-item">
          <span class="detail-label">Preço de Venda</span>
          <span class="detail-value" style="color: var(--green); font-size: 18px; font-weight: 700;">
            R$ ${parseFloat(produto.PREVEN_1).toFixed(2)}
          </span>
        </div>
      </div>
      <div class="estoque-grid">
        <h4>
          <span class="material-icons-round" style="font-size: 18px;">warehouse</span>
          Estoque por Loja
        </h4>
        <div class="estoque-lojas">
          ${estoques.map(e => {
            const saldo = parseFloat(e.SALDO_DISPONIVEL);
            const reservado = parseFloat(e.SALDO_RESERVADO);
            const pedido = parseFloat(e.QTD_PEDIDO_COMPRA);
            const transf = parseFloat(e.QTD_TRANSF_ANDAMENTO);
            const classe = saldo > 0 ? 'disponivel' : 'em-falta';

            let extras = [];
            if (reservado > 0) extras.push(`${reservado} reserv.`);
            if (pedido > 0) extras.push(`${pedido} em pedido`);
            if (transf > 0) extras.push(`${transf} em transf.`);

            return `
              <div class="loja-estoque ${classe}">
                <div>
                  <div class="loja-nome">${e.nomeEmpresa}</div>
                  ${extras.length ? `<div class="loja-extra">${extras.join(' • ')}</div>` : ''}
                </div>
                <div class="loja-saldo">${saldo} un.</div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    </div>
  `;
}

// ============================================
// MODAL — Produto
// ============================================

function initModal() {
  document.getElementById('modalClose').addEventListener('click', fecharModal);
  document.getElementById('modalOverlay').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) fecharModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') fecharModal();
  });
}

async function abrirProduto(codigo) {
  const overlay = document.getElementById('modalOverlay');
  const body = document.getElementById('modalBody');

  overlay.classList.add('active');
  body.innerHTML = '<div class="loading"><div class="spinner"></div> Carregando...</div>';

  try {
    const res = await apiFetch(`${API}/api/produto/${encodeURIComponent(codigo)}`);

    if (!res.ok) {
      body.innerHTML = `
        <div class="empty-state">
          <span class="material-icons-round">search_off</span>
          <p>Produto <strong>${codigo}</strong> não encontrado.</p>
        </div>`;
      return;
    }

    const data = await res.json();
    renderProdutoCard(body, data.produto, data.estoques);

  } catch (err) {
    body.innerHTML = `
      <div class="empty-state">
        <span class="material-icons-round">error</span>
        <p>Erro ao carregar produto.</p>
      </div>`;
  }
}

function fecharModal() {
  document.getElementById('modalOverlay').classList.remove('active');
}

// ============================================
// RELATÓRIO WHATSAPP (disparo pelo painel)
// ============================================

function setRelatorioStatus(msg, tipo) {
  const el = document.getElementById('relatorioStatusMsg');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    el.className = 'relatorio-status-msg';
    return;
  }
  el.style.display = 'block';
  el.textContent = msg;
  el.className = `relatorio-status-msg ${tipo === 'ok' ? 'ok' : 'err'}`;
}

async function loadRelatorioGrupos() {
  const wrap = document.getElementById('relatorioGruposWrap');
  if (!wrap) return;

  setRelatorioStatus('', null);
  wrap.innerHTML = '<p class="relatorio-loading">Carregando grupos…</p>';

  try {
    const res = await apiFetch(`${API}/api/whatsapp-grupos-relatorio`);
    const grupos = await res.json();

    if (!res.ok) {
      wrap.innerHTML = `<p class="relatorio-loading">Erro ao carregar lista (${res.status}).</p>`;
      return;
    }

    if (!Array.isArray(grupos) || grupos.length === 0) {
      wrap.innerHTML =
        '<p class="relatorio-loading">Nenhum grupo disponível. Verifique <code>GRUPOS</code> e <code>GRUPO_IDS</code> no servidor e se o bot monitora esses grupos.</p>';
      return;
    }

    wrap.innerHTML = `
      <div class="relatorio-grupos-grid">
        ${grupos
          .map(
            g => `
          <div class="relatorio-grupo-card" data-grupo-id="${escapeHtml(g.grupoId)}">
            <h4>${escapeHtml(g.lojaNome)}</h4>
            <span class="sub">${escapeHtml(g.grupoId)}</span>
            <div class="relatorio-grupo-btns">
              <button type="button" class="btn-enviar-relatorio" data-grupo-id="${escapeHtml(g.grupoId)}" data-tipo="dia">
                <span class="material-icons-round" style="font-size:18px;">today</span>
                Relatório do dia
              </button>
              <button type="button" class="btn-enviar-relatorio btn-enviar-relatorio--semana" data-grupo-id="${escapeHtml(g.grupoId)}" data-tipo="semana">
                <span class="material-icons-round" style="font-size:18px;">date_range</span>
                Relatório da semana
              </button>
            </div>
          </div>`
          )
          .join('')}
      </div>`;

    wrap.querySelectorAll('.btn-enviar-relatorio').forEach(btn => {
      btn.addEventListener('click', () =>
        dispararRelatorioWhatsapp(btn.dataset.grupoId, btn, btn.dataset.tipo || 'dia')
      );
    });
  } catch (e) {
    console.error(e);
    wrap.innerHTML = '<p class="relatorio-loading">Falha de rede ao carregar grupos.</p>';
  }
}

function setRelatorioEmailStatus(msg, tipo) {
  const el = document.getElementById('relatorioEmailStatusMsg');
  if (!el) return;
  if (!msg) {
    el.style.display = 'none';
    el.textContent = '';
    el.className = 'relatorio-status-msg';
    return;
  }
  el.style.display = 'block';
  el.textContent = msg;
  el.className = `relatorio-status-msg ${tipo === 'ok' ? 'ok' : 'err'}`;
}

function cardEmailManualHtml(item, opts = {}) {
  const loja = escapeHtml(item.lojaId);
  const nome = escapeHtml(item.lojaNome);
  const sub = opts.sub ? `<span class="sub">${opts.sub}</span>` : '';
  const semEmail = !item.temEmail;
  const cardClass = ['relatorio-grupo-card', semEmail ? 'relatorio-grupo-card--sem-email' : '']
    .filter(Boolean)
    .join(' ');

  let destHtml = '';
  if (semEmail) {
    destHtml = `
      <p class="relatorio-email-aviso">
        <span class="material-icons-round">warning</span>
        Nenhum e-mail em <code>porLoja["${loja}"]</code> no JSON.
      </p>`;
  } else if (item.destinatarios && item.destinatarios.length) {
    destHtml = `<span class="sub">${escapeHtml(item.destinatarios.join(', '))}</span>`;
  }

  const disabled = semEmail ? ' disabled' : '';
  const dataLoja = escapeHtml(opts.lojaEnvio || item.lojaId);

  return `
    <div class="${cardClass}" data-loja-id="${loja}">
      <h4>${nome}</h4>
      ${sub}
      ${destHtml}
      <div class="relatorio-grupo-btns">
        <button type="button" class="btn-enviar-relatorio" data-loja="${dataLoja}" data-tipo="dia"${disabled}>
          <span class="material-icons-round" style="font-size:18px;">today</span>
          Relatório do dia
        </button>
        <button type="button" class="btn-enviar-relatorio btn-enviar-relatorio--semana" data-loja="${dataLoja}" data-tipo="semana"${disabled}>
          <span class="material-icons-round" style="font-size:18px;">date_range</span>
          Relatório da semana
        </button>
      </div>
    </div>
  `;
}

let _relatorioEmailContagemTimer = null;

function emailsConfiguradosLoja(cfg, lojaId) {
  if (!cfg?.porLoja || !lojaId) return '';
  const row = cfg.porLoja.find(p => p.lojaId === lojaId);
  if (!row?.destinatarios?.length) return '';
  return row.destinatarios.join(', ');
}

function initRelatorioEmailCustomForm(cfg) {
  const card = document.getElementById('relatorioEmailCustomCard');
  const sel = document.getElementById('relatorioEmailCustomLoja');
  const inpDe = document.getElementById('relatorioEmailCustomDe');
  const inpAte = document.getElementById('relatorioEmailCustomAte');
  const inpEmails = document.getElementById('relatorioEmailCustomEmails');
  const btn = document.getElementById('btnRelatorioEmailCustomEnviar');
  if (!card || !sel) return;

  if (!cfg?.configurado) {
    card.style.display = 'none';
    return;
  }
  card.style.display = '';

  const lojas = cfg.lojasSelect || [];
  const opts = [
    ...lojas.map(l => ({
      id: l.lojaId,
      label: `${l.lojaNome} (${l.lojaId})`
    })),
    { id: 'todas', label: 'Consolidado — todas as lojas (1 Excel por loja)' }
  ];
  sel.innerHTML = opts
    .map(o => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.label)}</option>`)
    .join('');

  if (inpDe && cfg.dataDePadrao) inpDe.value = cfg.dataDePadrao;
  if (inpAte && cfg.dataAtePadrao) inpAte.value = cfg.dataAtePadrao;

  const refreshEmailsHint = () => {
    const lid = sel.value;
    const sugerido = emailsConfiguradosLoja(cfg, lid);
    if (inpEmails && sugerido && !inpEmails.value.trim()) {
      inpEmails.placeholder = sugerido;
    }
  };

  const agendarContagem = () => {
    clearTimeout(_relatorioEmailContagemTimer);
    _relatorioEmailContagemTimer = setTimeout(
      () => atualizarContagemRelatorioEmailCustom(),
      400
    );
  };

  sel.replaceWith(sel.cloneNode(true));
  const selNew = document.getElementById('relatorioEmailCustomLoja');
  selNew.addEventListener('change', () => {
    refreshEmailsHint();
    agendarContagem();
  });

  inpDe?.addEventListener('change', agendarContagem);
  inpAte?.addEventListener('change', agendarContagem);

  btn?.replaceWith(btn.cloneNode(true));
  document
    .getElementById('btnRelatorioEmailCustomEnviar')
    ?.addEventListener('click', () => dispararRelatorioEmailCustom());

  refreshEmailsHint();
  agendarContagem();
}

async function atualizarContagemRelatorioEmailCustom() {
  const el = document.getElementById('relatorioEmailCustomContagem');
  const sel = document.getElementById('relatorioEmailCustomLoja');
  const inpDe = document.getElementById('relatorioEmailCustomDe');
  const inpAte = document.getElementById('relatorioEmailCustomAte');
  if (!el || !sel || !inpDe || !inpAte) return;

  const dataDe = inpDe.value;
  const dataAte = inpAte.value;
  if (!dataDe || !dataAte) {
    el.textContent = 'Informe data inicial e final.';
    return;
  }

  el.textContent = 'A contar registos…';

  try {
    const q = new URLSearchParams({
      loja: sel.value,
      dataDe,
      dataAte
    });
    const res = await apiFetch(`${API}/api/relatorio-email/contagem?${q}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha');
    const lojaTxt = sel.value === 'todas' ? 'todas as lojas' : sel.options[sel.selectedIndex]?.text;
    el.textContent = `${data.total} registro(s) no período (${dataDe} a ${dataAte}) — ${lojaTxt}.`;
  } catch (e) {
    el.textContent = e.message || 'Não foi possível contar registos.';
  }
}

async function dispararRelatorioEmailCustom() {
  const btn = document.getElementById('btnRelatorioEmailCustomEnviar');
  const sel = document.getElementById('relatorioEmailCustomLoja');
  const inpDe = document.getElementById('relatorioEmailCustomDe');
  const inpAte = document.getElementById('relatorioEmailCustomAte');
  const inpEmails = document.getElementById('relatorioEmailCustomEmails');
  if (!btn || !sel || !inpDe || !inpAte || !inpEmails) return;

  const emails = inpEmails.value.trim();
  const dataDe = inpDe.value;
  const dataAte = inpAte.value;
  if (!emails) {
    setRelatorioEmailStatus('Informe pelo menos um e-mail destinatário.', 'err');
    return;
  }
  if (!dataDe || !dataAte) {
    setRelatorioEmailStatus('Informe data inicial e final.', 'err');
    return;
  }

  setRelatorioEmailStatus('', null);
  btn.disabled = true;
  const orig = btn.innerHTML;
  btn.innerHTML =
    '<span class="material-icons-round" style="font-size:18px;">hourglass_empty</span> Enviando…';

  try {
    const res = await apiFetch(`${API}/api/relatorio-email/enviar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        loja: sel.value,
        emails,
        dataDe,
        dataAte,
        tipo: 'dia'
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha');

    if (data.arquivos && data.arquivos.length) {
      setRelatorioEmailStatus(
        `Consolidado: ${data.total} registro(s), ${data.arquivos.length} Excel(s) → ${(data.destinatarios || []).join(', ')}`,
        'ok'
      );
    } else {
      const anexo = data.comAnexo ? ' com Excel' : ' (sem registros — só texto)';
      setRelatorioEmailStatus(
        `[${data.lojaNome || sel.value}] ${data.total} registro(s)${anexo} → ${(data.destinatarios || []).join(', ')} (${dataDe} a ${dataAte})`,
        'ok'
      );
    }
    loadRelatorioEmailConfig(true);
  } catch (e) {
    setRelatorioEmailStatus(e.message || 'Erro ao enviar e-mail.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function renderRelatorioEmailManual(cfg) {
  const wrap = document.getElementById('relatorioEmailManualWrap');
  if (!wrap) return;

  if (!cfg || !cfg.configurado) {
    wrap.innerHTML =
      '<p class="relatorio-loading">Configure SMTP no servidor para enviar relatórios por e-mail.</p>';
    return;
  }

  const lojas = cfg.lojasBot || [];
  if (lojas.length === 0) {
    wrap.innerHTML =
      '<p class="relatorio-loading">Nenhum grupo activo no bot. Verifique <code>GRUPOS</code> e <code>GRUPO_IDS</code> no servidor.</p>';
    return;
  }

  const cards = [];

  for (const loja of lojas) {
    cards.push(cardEmailManualHtml(loja, { sub: escapeHtml(loja.grupoId) }));
  }

  if (cfg.podePlanoCompleto) {
    cards.push(
      cardEmailManualHtml(
        {
          lojaId: 'todos',
          lojaNome: 'Plano completo',
          temEmail: true,
          destinatarios: [`${cfg.totalPlano || cfg.totalEnviosPorDisparo || 0} e-mail(s) — todas as lojas + consolidado`]
        },
        {
          lojaEnvio: 'todos',
          sub: 'Mesmo envio do automático (sexta)'
        }
      )
    );
  }

  const cons = cfg.consolidado;
  if (cons) {
    cards.push(
      cardEmailManualHtml(cons, {
        lojaEnvio: 'todas',
        sub: 'Consolidado — 1 e-mail, 1 Excel por loja (todasLojas)'
      })
    );
  }

  wrap.innerHTML = `<div class="relatorio-grupos-grid">${cards.join('')}</div>`;

  wrap.querySelectorAll('.btn-enviar-relatorio:not([disabled])').forEach(btn => {
    btn.addEventListener('click', () =>
      dispararRelatorioEmail(btn.dataset.tipo || 'dia', btn, btn.dataset.loja)
    );
  });
}

function setRelatorioEmailBadge(cfg) {
  const badge = document.getElementById('relatorioEmailBadge');
  if (!badge) return;
  if (!cfg || !cfg.configurado) {
    badge.textContent = 'Inativo';
    badge.className = 'badge badge--muted';
    return;
  }
  const n = cfg.totalEnviosPorDisparo || 0;
  badge.textContent = cfg.auto ? `${n} e-mails · auto` : `${n} e-mails`;
  badge.className = cfg.auto ? 'badge badge--ok' : 'badge';
}

function updateRelatorioEmailDetalhesSummary(cfg) {
  const det = document.getElementById('relatorioEmailDetalhes');
  const sum = det?.querySelector('summary');
  if (!sum) return;
  if (!cfg || !cfg.configurado) {
    sum.textContent = 'Configuração pendente — SMTP e destinatários';
    return;
  }
  const auto = cfg.auto
    ? `Automático: ${cfg.diaSemana || 'sexta'} ${cfg.horario || '17:50'}`
    : 'Envio só manual';
  sum.textContent = `SMTP configurado · ${auto} · ${cfg.totalEnviosPorDisparo || 0} e-mail(s) no plano`;
}

function buildRelatorioEmailConfigHtml(cfg) {
  if (!cfg.configurado) {
    return `
      <div class="relatorio-email-alert relatorio-email-alert--warn">
        <span class="material-icons-round">warning</span>
        <p>Configure <code>SMTP_*</code> no <code>.env</code> e destinatários em <code>config/email-relatorio.json</code>.</p>
      </div>`;
  }

  const globalTxt =
    cfg.todasLojas && cfg.todasLojas.length ? escapeHtml(cfg.todasLojas.join(', ')) : '—';
  const linhasPlano = (cfg.planoEnvio || [])
    .map(p => {
      const escopo =
        p.escopo === 'todas'
          ? '<span class="email-tag email-tag--global">Consolidado (1 Excel/loja)</span>'
          : '<span class="email-tag email-tag--loja">Por loja</span>';
      return `<tr>
        <td>${escopo} <strong>${escapeHtml(p.lojaNome)}</strong> <span class="email-loja-id">(${escapeHtml(p.lojaId)})</span></td>
        <td>${escapeHtml(p.destinatarios.join(', '))}</td>
      </tr>`;
    })
    .join('');
  const fusoTxt = cfg.fuso ? escapeHtml(cfg.fuso) : '—';
  const horarioTxt = escapeHtml(cfg.horario || '17:50');
  const tipoAutoTxt = escapeHtml(cfg.tipoAuto || 'semana');
  const autoAtivo = !!cfg.auto;
  const autoAgenda =
    cfg.frequencia === 'semanal'
      ? `Toda ${escapeHtml(cfg.diaSemana || 'sexta')} às ${horarioTxt}`
      : `Todos os dias às ${horarioTxt}`;
  const configArquivo = cfg.arquivoConfig
    ? `<p class="relatorio-email-meta">Arquivo: <code>${escapeHtml(cfg.arquivoConfig)}</code></p>`
    : '';

  let ultimoHtml =
    '<p class="relatorio-email-meta">Nenhum envio registado nesta sessão do servidor.</p>';
  if (cfg.ultimoEnvio) {
    const u = cfg.ultimoEnvio;
    if (u.ok && u.modo === 'todos' && Array.isArray(u.resultados)) {
      ultimoHtml = `<p class="relatorio-email-meta"><strong>Último disparo (plano):</strong> ${formatDate(u.em)} — ${u.enviados} e-mail(s)</p>`;
    } else if (u.ok) {
      ultimoHtml = `<p class="relatorio-email-meta"><strong>Último envio:</strong> ${formatDate(u.em)} — ${u.total ?? 0} registro(s)</p>`;
    } else {
      ultimoHtml = `<p class="relatorio-email-meta relatorio-email-meta--err"><strong>Falha:</strong> ${escapeHtml(u.erro || '')} (${formatDate(u.em)})</p>`;
    }
  }

  return `
    <div class="email-status-grid">
      <div class="email-stat-card email-stat-card--ok">
        <span class="material-icons-round">verified</span>
        <div>
          <span class="email-stat-label">SMTP</span>
          <span class="email-stat-value">Configurado</span>
        </div>
      </div>
      <div class="email-stat-card ${autoAtivo ? 'email-stat-card--ok' : 'email-stat-card--off'}">
        <span class="material-icons-round">${autoAtivo ? 'schedule_send' : 'schedule'}</span>
        <div>
          <span class="email-stat-label">Envio automático</span>
          <span class="email-stat-value">${autoAtivo ? 'Ativo' : 'Desligado'}</span>
          <span class="email-stat-hint">${autoAtivo ? `${autoAgenda} · relatório ${tipoAutoTxt}` : 'Só manual pelo painel'}</span>
        </div>
      </div>
      <div class="email-stat-card">
        <span class="material-icons-round">forward_to_inbox</span>
        <div>
          <span class="email-stat-label">Plano completo</span>
          <span class="email-stat-value">${cfg.totalEnviosPorDisparo || 0} e-mail(s)</span>
          <span class="email-stat-hint">Cada loja + consolidado</span>
        </div>
      </div>
      <div class="email-stat-card">
        <span class="material-icons-round">public</span>
        <div>
          <span class="email-stat-label">Fuso horário</span>
          <span class="email-stat-value">${fusoTxt}</span>
        </div>
      </div>
    </div>
    ${ultimoHtml}
    ${configArquivo}
    <div class="relatorio-email-plano">
      <div class="table-wrapper table-wrapper--email-plano">
        <table class="data-table data-table--email-plano">
          <thead><tr><th>Destino</th><th>E-mails</th></tr></thead>
          <tbody>${linhasPlano || '<tr><td colspan="2">Nenhum destinatário configurado.</td></tr>'}</tbody>
        </table>
      </div>
      <p class="relatorio-email-meta relatorio-email-meta--consolidado"><strong>todasLojas:</strong> ${globalTxt}</p>
    </div>`;
}

async function loadRelatorioEmailConfig(force = false) {
  const wrap = document.getElementById('relatorioEmailConfig');
  const manualWrap = document.getElementById('relatorioEmailManualWrap');
  if (!wrap) return;

  const loadId = ++_relatorioEmailLoadSeq;

  if (
    !force &&
    _relatorioEmailCfgCache &&
    Date.now() - _relatorioEmailCfgCacheAt < RELATORIO_EMAIL_CACHE_MS
  ) {
    const cfg = _relatorioEmailCfgCache;
    setRelatorioEmailBadge(cfg);
    updateRelatorioEmailDetalhesSummary(cfg);
    initRelatorioEmailCustomForm(cfg);
    renderRelatorioEmailManual(cfg);
    wrap.innerHTML = buildRelatorioEmailConfigHtml(cfg);
    return;
  }

  wrap.innerHTML = '<p class="relatorio-loading">Carregando configuração…</p>';
  if (manualWrap) {
    manualWrap.innerHTML = '<p class="relatorio-loading">Carregando lojas…</p>';
  }

  try {
    const cfg = await fetchRelatorioEmailConfig(force);
    if (loadId !== _relatorioEmailLoadSeq) return;

    setRelatorioEmailBadge(cfg);
    updateRelatorioEmailDetalhesSummary(cfg);
    initRelatorioEmailCustomForm(cfg);
    renderRelatorioEmailManual(cfg);

    if (loadId !== _relatorioEmailLoadSeq) return;
    wrap.innerHTML = buildRelatorioEmailConfigHtml(cfg);
  } catch (e) {
    if (loadId !== _relatorioEmailLoadSeq) return;
    console.error(e);
    const msg = escapeHtml(e.message || 'Erro');
    wrap.innerHTML = `<p class="relatorio-loading">Erro: ${msg}</p>`;
    if (manualWrap) {
      manualWrap.innerHTML = `<p class="relatorio-loading">Erro: ${msg}</p>`;
    }
    setRelatorioEmailBadge(null);
    updateRelatorioEmailDetalhesSummary(null);
  }
}

async function dispararRelatorioEmail(tipo, btn, loja) {
  const lojaId = loja || btn?.dataset?.loja || 'todas';
  setRelatorioEmailStatus('', null);
  btn.disabled = true;
  const orig = btn.innerHTML;
  btn.innerHTML =
    '<span class="material-icons-round" style="font-size:18px;">hourglass_empty</span> Enviando…';

  try {
    const res = await apiFetch(`${API}/api/relatorio-email/enviar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tipo, loja: lojaId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha');

    if (data.resultados && Array.isArray(data.resultados)) {
      const resumo = data.resultados
        .map(r => `${r.lojaNome}: ${r.total} reg. → ${(r.destinatarios || []).join(', ')}`)
        .join(' | ');
      setRelatorioEmailStatus(`Enviados ${data.enviados} e-mail(s). ${resumo}`, 'ok');
    } else {
      const anexo = data.comAnexo ? ' com Excel em anexo' : ' (sem registros — só texto)';
      setRelatorioEmailStatus(
        `[${data.lojaNome || lojaId}] ${(data.destinatarios || []).join(', ')} — ${data.total} registro(s)${anexo}.`,
        'ok'
      );
    }
    loadRelatorioEmailConfig(true);
  } catch (e) {
    setRelatorioEmailStatus(e.message || 'Erro ao enviar e-mail.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function dispararRelatorioWhatsapp(grupoId, btn, tipo = 'dia') {
  if (!grupoId || !btn) return;
  setRelatorioStatus('', null);
  btn.disabled = true;
  const orig = btn.innerHTML;
  btn.innerHTML =
    '<span class="material-icons-round" style="font-size:18px;">hourglass_empty</span> Enviando…';

  try {
    const res = await apiFetch(`${API}/api/disparar-relatorio-whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grupoId, tipo })
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      setRelatorioStatus(data.error || `Falha (${res.status})`, 'err');
    } else {
      setRelatorioStatus(
        tipo === 'semana'
          ? 'Relatório semanal enviado no grupo do WhatsApp.'
          : 'Relatório do dia enviado no grupo do WhatsApp.',
        'ok'
      );
    }
  } catch (e) {
    console.error(e);
    setRelatorioStatus(e.message || 'Erro de rede.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

// ============================================
// BANCO DE DADOS (PostgreSQL / fallback JSON)
// ============================================

function initBancoDados() {
  const search = document.getElementById('searchBanco');
  const loja = document.getElementById('filterBancoLoja');
  const btnRefresh = document.getElementById('btnBancoAtualizar');
  const btnPrev = document.getElementById('btnBancoPrev');
  const btnNext = document.getElementById('btnBancoNext');

  if (!search) return;

  let t;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      bancoOffset = 0;
      loadBancoTabela();
    }, 350);
  });

  if (loja) {
    loja.addEventListener('change', () => {
      bancoOffset = 0;
      loadBancoTabela();
    });
  }

  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => loadBancoDados());
  }

  if (btnPrev) {
    btnPrev.addEventListener('click', () => {
      bancoOffset = Math.max(0, bancoOffset - BANCO_PAGE_SIZE);
      loadBancoTabela();
    });
  }

  if (btnNext) {
    btnNext.addEventListener('click', () => {
      bancoOffset += BANCO_PAGE_SIZE;
      loadBancoTabela();
    });
  }
}

function syncFilterBancoLojas(empresas) {
  const sel = document.getElementById('filterBancoLoja');
  if (!sel || sel.dataset.filled === '1') return;
  Object.entries(empresas || {}).forEach(([id, nome]) => {
    const o = document.createElement('option');
    o.value = id;
    o.textContent = nome;
    sel.appendChild(o);
  });
  sel.dataset.filled = '1';
}

async function loadBancoDados() {
  await loadBancoInfo();
  bancoOffset = 0;
  await loadBancoTabela();
}

async function loadBancoInfo() {
  const wrap = document.getElementById('dbInfoCards');
  if (!wrap) return;

  wrap.innerHTML = '<p class="relatorio-loading">Carregando informações do banco…</p>';

  try {
    const res = await apiFetch(`${API}/api/banco/info`);
    const info = await res.json();
    if (!res.ok || !info.ativo) {
      wrap.innerHTML = `
        <div class="db-info-card db-info-card--warn">
          <span class="material-icons-round">storage</span>
          <div>
            <strong>PostgreSQL indisponível</strong>
            <p>${escapeHtml(info.error || info.mensagem || 'Configure BOT_PG_ENABLED=1 no .env e reinicie o painel.')}</p>
            <p class="db-info-meta">O painel só exibe dados da tabela <code>faltas</code> no PostgreSQL.</p>
          </div>
        </div>`;
      document.getElementById('bancoTotalBadge').textContent = '—';
      return;
    }

    const s = info.estatisticas || {};
    const srv = info.servidor || {};
    wrap.innerHTML = `
      <div class="db-info-card db-info-card--ok">
        <span class="material-icons-round">check_circle</span>
        <div>
          <strong>PostgreSQL conectado</strong>
          <p class="db-info-meta">Tabela <code>${escapeHtml(info.tabela || 'faltas')}</code></p>
        </div>
      </div>
      <div class="db-info-card">
        <span class="material-icons-round">dns</span>
        <div>
          <strong>Servidor</strong>
          <p class="db-info-meta">${escapeHtml(srv.host)}:${srv.port} · base <code>${escapeHtml(srv.database)}</code></p>
          <p class="db-info-meta">Utilizador: ${escapeHtml(srv.user)}</p>
        </div>
      </div>
      <div class="db-info-card">
        <span class="material-icons-round">inventory_2</span>
        <div>
          <strong>${s.total ?? 0}</strong>
          <p class="db-info-meta">registros na tabela</p>
        </div>
      </div>
      <div class="db-info-card">
        <span class="material-icons-round">store</span>
        <div>
          <strong>${s.lojas ?? 0}</strong>
          <p class="db-info-meta">lojas · ${s.produtosUnicos ?? 0} produtos únicos</p>
        </div>
      </div>
      <div class="db-info-card">
        <span class="material-icons-round">schedule</span>
        <div>
          <strong>Período</strong>
          <p class="db-info-meta">De ${formatDate(s.primeira)} até ${formatDate(s.ultima)}</p>
        </div>
      </div>`;

    if (Array.isArray(info.porLoja) && info.porLoja.length > 0) {
      wrap.innerHTML += `
        <div class="db-info-card db-info-card--wide">
          <span class="material-icons-round">pie_chart</span>
          <div>
            <strong>Por loja</strong>
            <p class="db-info-meta">${info.porLoja
              .map(l => `${escapeHtml(l.lojaNome || l.lojaId)}: ${l.qtd}`)
              .join(' · ')}</p>
          </div>
        </div>`;
    }

    document.getElementById('bancoTotalBadge').textContent = String(s.total ?? 0);

    const empRes = await apiFetch(`${API}/api/empresas`);
    const empresas = await empRes.json();
    syncFilterBancoLojas(empresas);
  } catch (e) {
    console.error(e);
    wrap.innerHTML = `
      <div class="db-info-card db-info-card--err">
        <span class="material-icons-round">error</span>
        <div><strong>Erro ao carregar banco</strong><p>${escapeHtml(e.message)}</p></div>
      </div>`;
  }
}

async function loadBancoTabela() {
  const tbody = document.querySelector('#tabelaBanco tbody');
  const pageInfo = document.getElementById('bancoPageInfo');
  const btnPrev = document.getElementById('btnBancoPrev');
  const btnNext = document.getElementById('btnBancoNext');
  if (!tbody) return;

  const loja = document.getElementById('filterBancoLoja')?.value || 'todas';
  const busca = document.getElementById('searchBanco')?.value.trim() || '';

  tbody.innerHTML = `<tr><td colspan="9"><div class="loading"><div class="spinner"></div> Carregando…</td></tr>`;

  try {
    const q = new URLSearchParams({
      limit: String(BANCO_PAGE_SIZE),
      offset: String(bancoOffset),
      loja,
      busca
    });
    const res = await apiFetch(`${API}/api/banco/faltas?${q}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro');

    const rows = data.rows || [];
    const total = data.total ?? 0;
    document.getElementById('bancoTotalBadge').textContent = String(total);

    if (rows.length === 0) {
      tbody.innerHTML = `
        <tr><td colspan="9">
          <div class="empty-state">
            <span class="material-icons-round">inbox</span>
            <p>Nenhum registro encontrado</p>
          </div>
        </td></tr>`;
    } else {
      tbody.innerHTML = rows
        .map(
          f => `
        <tr>
          <td>${f.id != null ? f.id : '—'}</td>
          <td><strong>${escapeHtml(f.codigo)}</strong></td>
          <td title="${escapeHtml(f.descricao)}">${escapeHtml(truncate(f.descricao, 40))}</td>
          <td>${f.quantidade ?? 1}</td>
          <td title="${escapeHtml(f.lojaId)}">${escapeHtml(f.lojaNome || f.lojaId || '—')}</td>
          <td>${escapeHtml(f.usuario || '—')}</td>
          <td>${formatDate(f.data)}</td>
          <td title="${escapeHtml(f.grupoId)}">${escapeHtml(truncate(f.grupoId, 28))}</td>
          <td title="${escapeHtml(f.observacao)}">${escapeHtml(truncate(f.observacao, 36))}</td>
        </tr>`
        )
        .join('');
    }

    const from = total === 0 ? 0 : bancoOffset + 1;
    const to = Math.min(bancoOffset + rows.length, total);
    if (pageInfo) {
      pageInfo.textContent = `${from}–${to} de ${total}${data.armazenamento ? ` (${data.armazenamento})` : ''}`;
    }
    if (btnPrev) btnPrev.disabled = bancoOffset <= 0;
    if (btnNext) btnNext.disabled = bancoOffset + BANCO_PAGE_SIZE >= total;
  } catch (e) {
    console.error(e);
    tbody.innerHTML = `
      <tr><td colspan="9">
        <div class="empty-state">
          <span class="material-icons-round">error</span>
          <p>${escapeHtml(e.message || 'Falha ao carregar registros')}</p>
        </div>
      </td></tr>`;
  }
}

// ============================================
// UTILITIES
// ============================================

function formatDate(dateStr) {
  if (!dateStr) return 'N/A';
  const d = new Date(dateStr);
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.substring(0, max) + '...' : str;
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
