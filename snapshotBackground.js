/**
 * Completa media_vendas em background após registo rápido no WhatsApp.
 */
const { buscarMediaVendas180d, labelPeriodoMediaVendas } = require('./database');
const { lojaIdParaErp } = require('./config');
const { faltasArmazenamentoPostgres, atualizarMediaSnapshotFalta, listarIdsSemMediaSnapshot } = require('./postgres');

const MAX_CONCORRENCIA = Math.max(
  1,
  parseInt(process.env.SNAPSHOT_BG_CONCURRENCY || '1', 10)
);

const fila = [];
let emExecucao = 0;
/** Evita o mesmo id na fila 2× (registo + reprocessar ao reiniciar). */
const idsAgendados = new Set();

function agendarCompletarSnapshotMedia(job) {
  const id = Number(job?.id);
  if (!Number.isFinite(id)) return;
  if (idsAgendados.has(id)) return;
  idsAgendados.add(id);
  fila.push({ ...job, id });
  processarFila();
}

function processarFila() {
  while (emExecucao < MAX_CONCORRENCIA && fila.length > 0) {
    emExecucao += 1;
    const job = fila.shift();
    executarJob(job)
      .catch(err => {
        console.warn(
          `⚠️ Snapshot BG falhou id=${job.id} ${job.codigo}/${job.lojaId}:`,
          err.message
        );
      })
      .finally(() => {
        emExecucao -= 1;
        processarFila();
      });
  }
}

async function executarJob({ id, codigo, lojaId }) {
  const faltaId = Number(id);
  const cod = String(codigo ?? '').padStart(5, '0');
  const empErp = lojaIdParaErp(lojaId);
  const t0 = Date.now();

  try {
    let mediaVendas = null;
    try {
      mediaVendas = await buscarMediaVendas180d(cod, empErp, { background: true });
    } catch (err) {
      console.warn(`⚠️ Média BG ${cod}/${empErp}:`, err.message);
      return;
    }

    await atualizarMediaSnapshotFalta(faltaId, {
      mediaVendas,
      periodoMedia: labelPeriodoMediaVendas()
    });

    const seg = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(
      `📊 Snapshot BG ok id=${faltaId} ${cod}/${lojaId} média=${mediaVendas ?? 'null'} (${seg}s)`
    );
  } finally {
    idsAgendados.delete(faltaId);
  }
}

/** Reprocessa faltas com snapshot parcial (sem média) após reinício do bot. */
async function reprocessarSnapshotsPendentes(limit = 80) {
  if (!faltasArmazenamentoPostgres()) return 0;
  const pendentes = await listarIdsSemMediaSnapshot(limit);
  for (const row of pendentes) {
    agendarCompletarSnapshotMedia({
      id: row.id,
      codigo: row.codigo,
      lojaId: row.loja_id
    });
  }
  if (pendentes.length > 0) {
    console.log(`📊 Snapshot BG: ${pendentes.length} falta(s) na fila (média pendente)`);
  }
  return pendentes.length;
}

function agendarSnapshotsAposRegisto(faltasRegistadas) {
  if (!faltasArmazenamentoPostgres()) return;
  const arr = Array.isArray(faltasRegistadas) ? faltasRegistadas : [];
  for (const f of arr) {
    if (f.id != null) {
      agendarCompletarSnapshotMedia({
        id: f.id,
        codigo: f.codigo,
        lojaId: f.lojaId
      });
    }
  }
}

module.exports = {
  agendarCompletarSnapshotMedia,
  agendarSnapshotsAposRegisto,
  reprocessarSnapshotsPendentes
};
