const nodemailer = require('nodemailer');
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const {
  parseListaEmails,
  carregarMapaDestinatarios,
  temDestinatariosConfigurados
} = require('./emailDestinatarios');

let transporter = null;

function destinatariosRelatorio() {
  const { todasLojas } = carregarMapaDestinatarios();
  return todasLojas;
}

function smtpConfigurado() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS ?? process.env.SMTP_PASSWORD;
  return Boolean(host && user && pass);
}

function emailRelatorioConfigurado() {
  return smtpConfigurado() && temDestinatariosConfigurados();
}

function mascaraEmail(email) {
  const [local, domain] = String(email).split('@');
  if (!domain) return '***';
  const vis = local.length <= 2 ? local[0] || '*' : local.slice(0, 2);
  return `${vis}***@${domain}`;
}

function getTransporter() {
  if (!emailRelatorioConfigurado()) {
    throw new Error('E-mail não configurado (SMTP_* e RELATORIO_EMAIL_TO no .env)');
  }
  if (!transporter) {
    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    const secure =
      String(process.env.SMTP_SECURE ?? '').toLowerCase() === 'true' || port === 465;
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS ?? process.env.SMTP_PASSWORD
      }
    });
  }
  return transporter;
}

/**
 * @param {{
 *   assunto: string,
 *   texto: string,
 *   caminhoAnexo?: string|null,
 *   nomeAnexo?: string,
 *   anexos?: Array<{ path: string, filename: string }>,
 *   to?: string[]
 * }} opts
 */
async function enviarEmailRelatorio(opts) {
  const { assunto, texto, caminhoAnexo, nomeAnexo, anexos, to: toOpt } = opts;
  const to = Array.isArray(toOpt) && toOpt.length ? toOpt : destinatariosRelatorio();
  if (!to.length) {
    throw new Error('Nenhum destinatário para este envio');
  }
  const from =
    process.env.RELATORIO_EMAIL_FROM ||
    process.env.SMTP_FROM ||
    process.env.SMTP_USER;
  const fromName = process.env.RELATORIO_EMAIL_FROM_NAME || 'Bot Faltas';

  const mail = {
    from: `"${fromName}" <${from}>`,
    to: to.join(', '),
    subject: assunto,
    text: texto
  };

  if (Array.isArray(anexos) && anexos.length > 0) {
    mail.attachments = anexos.map(a => ({ filename: a.filename, path: a.path }));
  } else if (caminhoAnexo && nomeAnexo) {
    mail.attachments = [{ filename: nomeAnexo, path: caminhoAnexo }];
  }

  const info = await getTransporter().sendMail(mail);
  return { messageId: info.messageId, destinatarios: to };
}

async function testarEmail() {
  if (!emailRelatorioConfigurado()) return false;
  await getTransporter().verify();
  return true;
}

module.exports = {
  destinatariosRelatorio,
  emailRelatorioConfigurado,
  smtpConfigurado,
  mascaraEmail,
  enviarEmailRelatorio,
  testarEmail,
  parseListaEmails
};
