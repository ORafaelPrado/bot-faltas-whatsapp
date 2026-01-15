const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const {
  buscarProduto,
  buscarEstoqueEmpresa,
  buscarMediaVendas180d,
  labelPeriodoMediaVendas
} = require('./database');
const { carregar } = require('./storage');
const {
  faltaTemSnapshot,
  estoqueFromSnapshot,
  estoqueCdFromSnapshot,
  produtoFromSnapshot,
  formatDataCurta
} = require('./faltaSnapshot');
const { lojaIdParaErp, normalizarLojaIdConfig } = require('./config');

const MODELO_RELATORIO = path.join(__dirname, 'Modelo relatorio.xlsx');
/** Loja fixa no ERP (VW_ESTOQUE) — col. 14 e 21 do Detalhado (estoque e pedido 006). */
const LOJA_ESTOQUE_CD = String(process.env.DB_LOJA_ESTOQUE_CD || '006')
  .replace(/\D/g, '')
  .padStart(3, '0');
const NUM_COLS_DETALHADO = 26;
/** Detalhado: rótulo TOTAL uma coluna antes de Valor Perdido (col. 7). */
const COL_VALOR_PERDIDO_DET = 7;
const COL_TOTAL_ROTULO_DET = COL_VALOR_PERDIDO_DET - 1;
const COL_TOTAL_VALOR_DET = COL_VALOR_PERDIDO_DET;
const COL_MEDIA_VENDAS_DET = 12;

/** Texto não vazio? (grupo de produto / ativo p/ compras vindos do snapshot ou ao vivo). */
function textoNaoVazio(v) {
  return v != null && String(v).trim() !== '';
}

/** Data → 'dd/MM/aaaa' ou 'Não encontrado' (coluna Última entrada/venda). */
function dataOuNaoEncontrado(val) {
  const s = formatDataCurta(val);
  return s == null ? 'Não encontrado' : s;
}

/** Ativo para Compras: 'S'→'Sim', 'N'→'Não' (mantém outros valores como vierem). */
function ativoComprasLabel(val) {
  if (val == null) return '';
  const s = String(val).trim().toUpperCase();
  if (s === 'S' || s === 'SIM') return 'Sim';
  if (s === 'N' || s === 'NAO' || s === 'NÃO') return 'Não';
  return String(val).trim();
}

/**
 * Remove sufixos que o bot antigo acrescentava na observação (já há colunas Código/Descrição).
 */
function limparSufixosObservacaoBot(texto) {
  let s = String(texto ?? '').trim();
  if (!s) return '';
  const reProd = /\s*\|\s*Produto:\s*.+$/is;
  const reQtd = /\s*\|\s*Qtd faltante:\s*\d+\s*$/i;
  for (let i = 0; i < 10; i++) {
    const n = s.replace(reProd, '').replace(reQtd, '').trimEnd();
    if (n === s) break;
    s = n;
  }
  return s.trim();
}

function numeroOuVazio(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function arredondarMoeda(n) {
  return Math.round(n * 100) / 100;
}

/** Preço de venda × quantidade faltante. */
function calcularValorPerdido(precoVenda, qtd) {
  if (precoVenda == null || !Number.isFinite(precoVenda)) return null;
  return arredondarMoeda(precoVenda * qtd);
}

function qtdFaltaRegistro(item) {
  if (item.quantidade != null && item.quantidade !== '') {
    const n = Number(item.quantidade);
    return Number.isFinite(n) ? n : 1;
  }
  return 1;
}

/** Remove células do modelo (ex.: linhas de exemplo) abaixo dos dados novos. */
function limparLinhasApartir(ws, primeiraLinha, numCols, linhasExtras = 80) {
  const fim = Math.max(ws.rowCount || 0, primeiraLinha + linhasExtras);
  for (let rr = primeiraLinha; rr <= fim; rr++) {
    const row = ws.getRow(rr);
    for (let c = 1; c <= numCols; c++) {
      row.getCell(c).value = null;
    }
  }
}

const DIAS_ACAO_HISTORICO = 180;
const MS_ACAO_HISTORICO = DIAS_ACAO_HISTORICO * 24 * 60 * 60 * 1000;

function normCodigoFalta(c) {
  return String(c ?? '')
    .replace(/\D/g, '')
    .padStart(5, '0');
}

function normLojaFalta(id) {
  return String(id ?? '001')
    .replace(/\D/g, '')
    .padStart(3, '0');
}

function chaveAcaoHistorico(r) {
  const g = r.grupoId != null ? String(r.grupoId) : '';
  const c = normCodigoFalta(String(r.codigo ?? '').padStart(5, '0'));
  return `${g}|${normLojaFalta(r.lojaId)}|${c}`;
}

/** Contagem de faltas por (grupo + loja + código) nos últimos 180 dias (referência: data de geração do arquivo). */
function mapContagem180Dias(todos, refDate = new Date()) {
  const limite = refDate.getTime() - MS_ACAO_HISTORICO;
  const m = new Map();
  for (const r of todos) {
    const t = new Date(r.data).getTime();
    if (!Number.isFinite(t) || t < limite) continue;
    const k = chaveAcaoHistorico(r);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

function parseNumAcao(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/**
 * Coluna "Ações" — possível divergência → revisar mín./máx./compra.
 * @param {number} qtdFalta — quantidade faltante do registro
 */
function textoAcao(est, qtdFalta) {
  const saldoDisp = est != null ? parseNumAcao(est.SALDO_DISPONIVEL) : null;

  if (saldoDisp != null && saldoDisp >= qtdFalta) {
    return 'POSSÍVEL DIVERGÊNCIA';
  }

  const estMax = est != null ? parseNumAcao(est.EST_MAX) : null;
  const media = est != null ? parseNumAcao(est.MEDIA_VENDAS) : null;
  const semEstoque = saldoDisp == null || saldoDisp <= 0;
  const condMinMax =
    semEstoque && estMax != null && Number.isFinite(estMax) && estMax <= qtdFalta;
  const condMedia =
    media != null && Number.isFinite(media) && media <= qtdFalta;

  if (condMinMax || condMedia) {
    return 'REVISAR MÍNIMO E MÁXIMO E COMPRA';
  }

  return '';
}

const ORIENTACAO_POR_ACAO = {
  'POSSÍVEL DIVERGÊNCIA':
    'Efetuar contagem do item e validar possível divergência de estoque.',
  'REVISAR MÍNIMO E MÁXIMO E COMPRA':
    'Avaliar necessidade de alteração de mínimo e máximo na unidade e/ou compra.'
};

function textoOrientacaoAcao(acaoCurta) {
  if (!acaoCurta) return '';
  return ORIENTACAO_POR_ACAO[acaoCurta] || '';
}

function estoqueComMedia(est, mediaVendas) {
  if (est) {
    return {
      ...est,
      MEDIA_VENDAS: mediaVendas != null ? mediaVendas : est.MEDIA_VENDAS
    };
  }
  if (mediaVendas != null) return { MEDIA_VENDAS: mediaVendas };
  return null;
}

/**
 * Gera o Excel a partir de `Modelo relatorio.xlsx` (abas Detalhado + Resumo).
 * Dados de produto/estoque: VW_PRODUTOS + VW_ESTOQUE por loja do registro (`lojaId`);
 * colunas J/M do Detalhado: VW_ESTOQUE da loja CD (`DB_LOJA_ESTOQUE_CD`, padrão 006).
 * @param {string} [caminhoArquivo] — destino do arquivo gerado
 */
async function gerarRelatorio(faltas, caminhoArquivo = 'relatorio.xlsx') {
  if (!fs.existsSync(MODELO_RELATORIO)) {
    throw new Error(`Modelo não encontrado: ${MODELO_RELATORIO}`);
  }

  const cache = new Map();
  const cacheEstoqueCd = new Map();

  /** Saldo e pedido na loja CD (padrão 006): snapshot do registro; fallback ao vivo só legado. */
  async function estoqueLojaCd(codigoBruto, itemRegistro = null) {
    const cod = String(codigoBruto ?? '').padStart(5, '0');

    const snap = itemRegistro ? estoqueCdFromSnapshot(itemRegistro) : null;
    if (snap) {
      return {
        saldoDisponivel: numeroOuVazio(snap.saldoDisponivel),
        qtdPedidoCompra: numeroOuVazio(snap.qtdPedidoCompra)
      };
    }

    const key = `${LOJA_ESTOQUE_CD}|${cod}`;
    if (cacheEstoqueCd.has(key)) return cacheEstoqueCd.get(key);

    const est = await buscarEstoqueEmpresa(cod, LOJA_ESTOQUE_CD);
    const dados = {
      saldoDisponivel: est != null ? numeroOuVazio(est.SALDO_DISPONIVEL) : null,
      qtdPedidoCompra: est != null ? numeroOuVazio(est.QTD_PEDIDO_COMPRA) : null
    };
    cacheEstoqueCd.set(key, dados);
    return dados;
  }

  async function produtoEEstoque(codigoBruto, lojaId, itemRegistro = null) {
    const cod = String(codigoBruto ?? '').padStart(5, '0');
    const emp = String(lojaId ?? '001')
      .replace(/\D/g, '')
      .padStart(3, '0');
    const key = `${cod}|${emp}`;
    if (cache.has(key)) return cache.get(key);

    if (itemRegistro && faltaTemSnapshot(itemRegistro)) {
      const prod = produtoFromSnapshot(itemRegistro);
      const est = estoqueFromSnapshot(itemRegistro);
      // Snapshots antigos (anteriores à migração) não têm grupo/ativo/última entrada/venda.
      // Completa ao vivo uma única vez por código/loja (cacheado abaixo).
      const semCamposNovos =
        !textoNaoVazio(prod?.GRUPO_PRODUTO) &&
        !textoNaoVazio(prod?.ATIVO_COMPRAS) &&
        est?.ULTIMA_ENTRADA == null &&
        est?.ULTIMA_VENDA == null;
      if (semCamposNovos) {
        const [prodLive, estLive] = await Promise.all([
          buscarProduto(cod),
          buscarEstoqueEmpresa(cod, emp)
        ]);
        if (prod && prodLive) {
          if (!textoNaoVazio(prod.GRUPO_PRODUTO)) prod.GRUPO_PRODUTO = prodLive.GRUPO_PRODUTO ?? '';
          if (!textoNaoVazio(prod.ATIVO_COMPRAS)) prod.ATIVO_COMPRAS = prodLive.ATIVO_COMPRAS ?? '';
        }
        if (est && estLive) {
          if (est.ULTIMA_ENTRADA == null) est.ULTIMA_ENTRADA = estLive.ULTIMA_ENTRADA ?? null;
          if (est.ULTIMA_VENDA == null) est.ULTIMA_VENDA = estLive.ULTIMA_VENDA ?? null;
        }
      }
      let mediaVendas =
        itemRegistro.mediaVendas != null
          ? itemRegistro.mediaVendas
          : itemRegistro.media_vendas != null
            ? itemRegistro.media_vendas
            : null;
      if (mediaVendas == null) {
        const lojaNorm = normalizarLojaIdConfig(lojaId ?? '001');
        mediaVendas = await buscarMediaVendas180d(cod, lojaIdParaErp(lojaNorm));
      }
      const pair = { prod, est, mediaVendas };
      cache.set(key, pair);
      return pair;
    }

    const [prod, est, mediaVendas] = await Promise.all([
      buscarProduto(cod),
      buscarEstoqueEmpresa(cod, emp),
      buscarMediaVendas180d(cod, emp)
    ]);
    const pair = { prod, est, mediaVendas };
    cache.set(key, pair);
    return pair;
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(MODELO_RELATORIO);

  const wsDet = wb.getWorksheet('Detalhado');
  const wsRes = wb.getWorksheet('Resumo');
  if (!wsDet || !wsRes) {
    throw new Error('O modelo deve conter as abas "Detalhado" e "Resumo".');
  }

  wsDet.getColumn(6).numFmt = '#,##0.00';
  wsDet.getColumn(7).numFmt = '#,##0.00';
  wsDet.getColumn(COL_MEDIA_VENDAS_DET).numFmt = '#,##0.0000';
  const rotuloMediaVendas = `Média vendas (${labelPeriodoMediaVendas()})`;
  const celMediaDet = wsDet.getRow(1).getCell(COL_MEDIA_VENDAS_DET);
  if (celMediaDet.value != null && String(celMediaDet.value).trim() !== '') {
    celMediaDet.value = rotuloMediaVendas;
  }

  const agoraRel = new Date();
  const contagem180 = mapContagem180Dias(await carregar(), agoraRel);

  /** Resumo por grupo + loja + código (não mistura o mesmo produto entre lojas). */
  const resumo = {};
  let linhaDet = 2;
  let somaValorPerdido = 0;

  for (const item of faltas) {
    const { prod, est, mediaVendas: mediaVendasRaw } = await produtoEEstoque(
      item.codigo,
      item.lojaId,
      item
    );
    const codigo = prod?.CODIGO ?? String(item.codigo ?? '').padStart(5, '0');
    const descricao = prod?.DESCRICAO ?? item.descricao ?? '';
    const qtd = qtdFaltaRegistro(item);
    const precoVenda = numeroOuVazio(
      item.precoVenda != null ? item.precoVenda : prod?.PREVEN_1
    );
    const valorPerdido =
      item.valorPerdido != null
        ? numeroOuVazio(item.valorPerdido)
        : calcularValorPerdido(precoVenda, qtd);
    if (valorPerdido != null) somaValorPerdido += valorPerdido;
    const mediaVendas = numeroOuVazio(
      mediaVendasRaw != null ? mediaVendasRaw : est?.MEDIA_VENDAS
    );
    const marca = prod?.MARCA ?? item.marca ?? '';
    const departamento = prod?.DEPARTAMENTO ?? item.departamento ?? '';
    const grupoProduto = prod?.GRUPO_PRODUTO ?? item.grupoProduto ?? '';
    const ativoCompras = ativoComprasLabel(prod?.ATIVO_COMPRAS ?? item.ativoCompras);
    const ultimaEntrada = dataOuNaoEncontrado(
      est?.ULTIMA_ENTRADA ?? item.ultimaEntrada
    );
    const ultimaVenda = dataOuNaoEncontrado(
      est?.ULTIMA_VENDA ?? item.ultimaVenda
    );
    const opcaoEstMinRaw = est?.OPCAO_EST_MIN ?? item.opcaoEstMin;
    const opcaoEstMin =
      opcaoEstMinRaw != null && String(opcaoEstMinRaw).trim() !== ''
        ? String(opcaoEstMinRaw).trim().toUpperCase()
        : '';

    const cnt180 = contagem180.get(chaveAcaoHistorico({ ...item, codigo })) ?? 0;
    const acao = textoAcao(estoqueComMedia(est, mediaVendas), qtd);
    const estCd = await estoqueLojaCd(codigo, item);

    const valsDet = [
      new Date(item.data).toLocaleString('pt-BR'),
      codigo,
      qtd,
      descricao,
      cnt180,
      precoVenda,
      valorPerdido,
      marca,
      departamento,
      grupoProduto,
      ativoCompras,
      mediaVendas,
      est ? numeroOuVazio(est.SALDO_DISPONIVEL) : null,
      estCd.saldoDisponivel,
      est ? numeroOuVazio(est.EST_MIN) : null,
      est ? numeroOuVazio(est.EST_MAX) : null,
      ultimaEntrada,
      ultimaVenda,
      est ? numeroOuVazio(est.QTD_TRANSF_ANDAMENTO) : null,
      est ? numeroOuVazio(est.QTD_PEDIDO_COMPRA) : null,
      estCd.qtdPedidoCompra,
      opcaoEstMin,
      acao,
      item.usuario ?? '',
      item.lojaNome ?? '',
      limparSufixosObservacaoBot(item.observacao)
    ];
    // ExcelJS: índice 0 do array = coluna A (não usar [undefined, ...] — desloca tudo para a direita)
    wsDet.getRow(linhaDet).values = valsDet;
    linhaDet += 1;

    const chaveRes = chaveAcaoHistorico({ ...item, codigo });
    if (!resumo[chaveRes]) {
      resumo[chaveRes] = {
        codigo,
        grupoId: item.grupoId,
        lojaId: item.lojaId,
        lojaNome: item.lojaNome ?? '',
        descricao,
        nRegistros: 0,
        qtdFaltaSoma: 0,
        ultima: item.data
      };
    }
    const agg = resumo[chaveRes];
    agg.nRegistros += 1;
    agg.qtdFaltaSoma += qtd;
    if (new Date(item.data) > new Date(agg.ultima)) {
      agg.ultima = item.data;
      agg.descricao = descricao;
      agg.lojaNome = item.lojaNome ?? agg.lojaNome;
    }
  }

  const cabResumo = [
    'Código',
    'Descrição',
    'Loja',
    'Nº de faltas registradas',
    'Qtd. faltante (total)',
    'Última ocorrência',
    'Ações',
    'Orientação'
  ];
  wsRes.getRow(1).values = cabResumo;
  const r1res = wsRes.getRow(1);
  for (let c = 1; c <= cabResumo.length; c++) {
    const cell = r1res.getCell(c);
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  }
  wsRes.getColumn(7).width = 28;
  wsRes.getColumn(8).width = 52;

  const chavesResumo = Object.keys(resumo).sort(
    (a, b) => resumo[b].nRegistros - resumo[a].nRegistros
  );
  let linhaRes = 2;
  for (const chave of chavesResumo) {
    const agg = resumo[chave];
    const { est, mediaVendas: mediaResRaw } = await produtoEEstoque(
      agg.codigo,
      agg.lojaId
    );
    const mediaRes = numeroOuVazio(mediaResRaw);
    const cnt180 = contagem180.get(chave) ?? 0;
    const acaoCurta = textoAcao(
      estoqueComMedia(est, mediaRes),
      agg.qtdFaltaSoma
    );
    const orientacao = textoOrientacaoAcao(acaoCurta);
    wsRes.getRow(linhaRes).values = [
      agg.codigo,
      agg.descricao,
      agg.lojaNome || normLojaFalta(agg.lojaId),
      cnt180,
      agg.qtdFaltaSoma,
      new Date(agg.ultima).toLocaleString('pt-BR'),
      acaoCurta,
      orientacao
    ];
    const row = wsRes.getRow(linhaRes);
    row.getCell(8).alignment = { vertical: 'top', wrapText: true };
    linhaRes += 1;
  }

  if (faltas.length > 0) {
    const rowTotal = wsDet.getRow(linhaDet);
    rowTotal.getCell(3).value = null;
    rowTotal.getCell(COL_TOTAL_ROTULO_DET).value = 'TOTAL';
    rowTotal.getCell(COL_TOTAL_VALOR_DET).value = arredondarMoeda(somaValorPerdido);
    rowTotal.getCell(COL_TOTAL_VALOR_DET).numFmt = '#,##0.00';
    const refFont = wsDet.getRow(1).getCell(1).font;
    if (refFont) {
      rowTotal.getCell(COL_TOTAL_ROTULO_DET).font = { ...refFont, bold: true };
      rowTotal.getCell(COL_TOTAL_VALOR_DET).font = { ...refFont, bold: true };
    }
    linhaDet += 1;
  }

  limparLinhasApartir(wsDet, linhaDet, NUM_COLS_DETALHADO);
  limparLinhasApartir(wsRes, linhaRes, cabResumo.length);

  await wb.xlsx.writeFile(caminhoArquivo);
}

module.exports = { gerarRelatorio, limparSufixosObservacaoBot, MODELO_RELATORIO };
