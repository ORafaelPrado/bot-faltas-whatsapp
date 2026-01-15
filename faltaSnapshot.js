const {
  buscarMediaVendas180d,
  labelPeriodoMediaVendas
} = require('./database');
const { normalizarLojaIdConfig, lojaIdParaErp } = require('./config');

function parseNumero(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(String(val).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function arredondarMoeda(n) {
  return Math.round(n * 100) / 100;
}

/** Texto não vazio ou null (grupo de produto / ativo p/ compras). */
function textoOuNull(val) {
  if (val == null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
}

/** Data (ERP) → 'dd/MM/aaaa' ou null. Aceita Date ou string (BR/ISO). */
function formatDataCurta(val) {
  if (val == null || val === '') return null;

  // String já formatada — NÃO reparsear (new Date('02/06/2026') vira MM/DD e troca dia/mês).
  if (typeof val === 'string') {
    const s = val.trim();
    if (s === '') return null;
    const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); // dd/MM/aaaa → mantém
    if (br) return s;
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/); // aaaa-mm-dd[...] → converte sem fuso
    if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  }

  const d = val instanceof Date ? val : new Date(val);
  if (!Number.isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const aa = d.getFullYear();
    if (aa > 1900) return `${dd}/${mm}/${aa}`;
  }

  const s = String(val).trim();
  return s === '' ? null : s;
}

function calcularValorPerdido(precoVenda, quantidade) {
  const preco = parseNumero(precoVenda);
  const qtd = parseNumero(quantidade);
  if (preco == null || qtd == null) return null;
  return arredondarMoeda(preco * qtd);
}

/** Registo tem snapshot do relatório gravado no PostgreSQL. */
function faltaTemSnapshot(item) {
  if (!item) return false;
  if (item.snapshotEm != null || item.snapshot_em != null) return true;
  return (
    item.precoVenda != null ||
    item.preco_venda != null ||
    item.mediaVendas != null ||
    item.media_vendas != null
  );
}

/** Objeto estoque no formato VW_ESTOQUE a partir do registo PG. */
function estoqueFromSnapshot(item) {
  if (!faltaTemSnapshot(item)) return null;
  return {
    SALDO_DISPONIVEL: item.saldoDisponivel ?? item.saldo_disponivel,
    SALDO_RESERVADO: item.saldoReservado ?? item.saldo_reservado,
    QTD_PEDIDO_COMPRA: item.qtdPedidoCompra ?? item.qtd_pedido_compra,
    QTD_TRANSF_ANDAMENTO: item.qtdTransfAndamento ?? item.qtd_transf_andamento,
    EST_MIN: item.estMin ?? item.est_min,
    EST_MAX: item.estMax ?? item.est_max,
    OPCAO_EST_MIN: item.opcaoEstMin ?? item.opcao_est_min,
    MEDIA_VENDAS: item.mediaVendas ?? item.media_vendas,
    ULTIMA_ENTRADA: item.ultimaEntrada ?? item.ultima_entrada,
    ULTIMA_VENDA: item.ultimaVenda ?? item.ultima_venda
  };
}

/** Produto mínimo a partir do snapshot (evita VW_PRODUTOS no relatório). */
function produtoFromSnapshot(item) {
  if (!faltaTemSnapshot(item)) return null;
  const codigo = String(item.codigo ?? '').padStart(5, '0');
  return {
    CODIGO: codigo,
    DESCRICAO: item.descricao ?? '',
    MARCA: item.marca ?? '',
    FORNECEDOR: item.fornecedor ?? '',
    DEPARTAMENTO: item.departamento ?? '',
    PREVEN_1: item.precoVenda ?? item.preco_venda,
    GRUPO_PRODUTO: item.grupoProduto ?? item.grupo_produto ?? '',
    ATIVO_COMPRAS: item.ativoCompras ?? item.ativo_compras ?? ''
  };
}

function montarSnapshotParcial(faltaBase, ctx = {}) {
  const { produto = null, estoqueLoja = null, estoqueCd = null } = ctx;
  const codigo = String(faltaBase.codigo ?? '').padStart(5, '0');
  const lojaId = normalizarLojaIdConfig(faltaBase.lojaId ?? '001');
  const quantidade =
    Number(faltaBase.quantidade) > 0 ? Math.floor(Number(faltaBase.quantidade)) : 1;
  const precoVenda = produto != null ? parseNumero(produto.PREVEN_1) : null;
  const est = estoqueLoja;

  return {
    ...faltaBase,
    codigo,
    lojaId,
    quantidade,
    descricao: faltaBase.descricao ?? produto?.DESCRICAO ?? null,
    precoVenda,
    marca: produto?.MARCA != null ? String(produto.MARCA) : null,
    departamento: produto?.DEPARTAMENTO != null ? String(produto.DEPARTAMENTO) : null,
    fornecedor: produto?.FORNECEDOR != null ? String(produto.FORNECEDOR) : null,
    grupoProduto: produto != null ? textoOuNull(produto.GRUPO_PRODUTO) : null,
    ativoCompras: produto != null ? textoOuNull(produto.ATIVO_COMPRAS) : null,
    ultimaEntrada: est != null ? formatDataCurta(est.ULTIMA_ENTRADA) : null,
    ultimaVenda: est != null ? formatDataCurta(est.ULTIMA_VENDA) : null,
    saldoDisponivel: est != null ? parseNumero(est.SALDO_DISPONIVEL) : null,
    saldoReservado: est != null ? parseNumero(est.SALDO_RESERVADO) : null,
    qtdPedidoCompra: est != null ? parseNumero(est.QTD_PEDIDO_COMPRA) : null,
    qtdTransfAndamento: est != null ? parseNumero(est.QTD_TRANSF_ANDAMENTO) : null,
    estMin: est != null ? parseNumero(est.EST_MIN) : null,
    estMax: est != null ? parseNumero(est.EST_MAX) : null,
    opcaoEstMin:
      est?.OPCAO_EST_MIN != null && String(est.OPCAO_EST_MIN).trim() !== ''
        ? String(est.OPCAO_EST_MIN).trim().toUpperCase()
        : null,
    saldoDisponivelCd: estoqueCd != null ? parseNumero(estoqueCd.SALDO_DISPONIVEL) : null,
    qtdPedidoCompraCd: estoqueCd != null ? parseNumero(estoqueCd.QTD_PEDIDO_COMPRA) : null,
    mediaVendas: null,
    periodoMedia: null,
    valorPerdido: calcularValorPerdido(precoVenda, quantidade),
    snapshotEm: new Date()
  };
}

/** Registo rápido (sem média) — média preenchida em background. */
function enriquecerFaltaRapida(faltaBase, ctx = {}) {
  return montarSnapshotParcial(faltaBase, ctx);
}

/** Registo completo síncrono (scripts / legado dados.json). */
async function enriquecerFalta(faltaBase, ctx = {}) {
  const parcial = montarSnapshotParcial(faltaBase, ctx);
  const lojaId = parcial.lojaId;
  let mediaVendas = null;
  try {
    mediaVendas = await buscarMediaVendas180d(parcial.codigo, lojaIdParaErp(lojaId));
  } catch (err) {
    console.warn(`⚠️ Média não obtida ${parcial.codigo}/${lojaId}:`, err.message);
  }
  return {
    ...parcial,
    mediaVendas,
    periodoMedia: labelPeriodoMediaVendas()
  };
}

/** Estoque loja CD (006) a partir do snapshot — evita VW_ESTOQUE ao gerar relatório. */
function estoqueCdFromSnapshot(item) {
  if (!faltaTemSnapshot(item)) return null;
  const saldo =
    item.saldoDisponivelCd != null
      ? item.saldoDisponivelCd
      : item.saldo_disponivel_cd != null
        ? item.saldo_disponivel_cd
        : null;
  const pedido =
    item.qtdPedidoCompraCd != null
      ? item.qtdPedidoCompraCd
      : item.qtd_pedido_compra_cd != null
        ? item.qtd_pedido_compra_cd
        : null;
  if (saldo == null && pedido == null) return null;
  return { saldoDisponivel: saldo, qtdPedidoCompra: pedido };
}

module.exports = {
  enriquecerFalta,
  enriquecerFaltaRapida,
  faltaTemSnapshot,
  estoqueFromSnapshot,
  estoqueCdFromSnapshot,
  produtoFromSnapshot,
  calcularValorPerdido,
  formatDataCurta
};
