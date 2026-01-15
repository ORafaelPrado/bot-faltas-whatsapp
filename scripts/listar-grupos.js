/**
 * Lista IDs (@g.us) de todos os grupos do WhatsApp da sessão atual.
 * Uso na VPS:
 *   cd /opt/BOT-COMPRAS && pm2 stop bot-whatsapp && node scripts/listar-grupos.js && pm2 start bot-whatsapp
 */
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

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

client.on('qr', qr => {
  console.log('Escaneie o QR abaixo (sessão ausente ou inválida):');
  qrcode.generate(qr, { small: true });
});

client.on('ready', async () => {
  try {
    const chats = await client.getChats();
    const grupos = chats.filter(c => c.isGroup);
    console.log('\n--- Grupos (copie os IDs para GRUPO_IDS no .env) ---\n');
    grupos
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'))
      .forEach(g => {
        const nome = g.name || '(sem nome)';
        console.log(`${nome}`);
        console.log(`  ${g.id._serialized}\n`);
      });
    console.log('--- Uma linha para GRUPO_IDS (exemplo) ---\n');
    console.log(
      grupos.map(g => g.id._serialized).join(',')
    );
    console.log('\nTotal:', grupos.length, 'grupo(s)\n');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    await client.destroy();
    process.exit(process.exitCode || 0);
  }
});

client.on('auth_failure', msg => {
  console.error('Falha de autenticação:', msg);
  process.exit(1);
});

client.initialize();
