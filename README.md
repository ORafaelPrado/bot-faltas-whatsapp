# Bot Faltas — WhatsApp + Dashboard + Relatórios

Sistema full-stack para **registrar faltas de produtos** reportadas por lojas via **WhatsApp**, enriquecer cada registro com dados do **ERP (MySQL)** e gerar **relatórios Excel** enviados por **e-mail**, com painel web para consulta e disparos manuais.

> **Versão para portfolio (GitHub / LinkedIn):** sem credenciais, sem dados reais de clientes ou produtos. Configure `.env` e `config.js` no seu ambiente.

---

## Destaques de engenharia

- **Snapshot point-in-time** — cada falta congela preço, estoque, média de vendas e demais campos comerciais **no instante do registro**; o relatório semanal lê o histórico, não o ERP ao vivo
- **Migrations incrementais** — evolução do schema PostgreSQL em `sql/postgres/migrate_*.sql`, aplicável em produção sem recriar a base
- **Jobs em background** — enriquecimento assíncrono (`snapshotBackground.js`) para não bloquear a resposta do bot no WhatsApp (ex.: média de vendas com consulta lenta ao ERP)

---

## Funcionalidades

- **Bot WhatsApp** ([whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js)) monitorando grupos por loja — **não** usa Baileys
- Registro por **texto**, **foto + legenda** ou **foto + código posterior**
- **Snapshot** no PostgreSQL: estoque, preço, média de vendas e demais campos **congelados no momento do registro**
- **Relatório Excel** (template `Modelo relatorio.xlsx`) com abas Detalhado e Resumo
- **Regras de ação**: possível divergência de estoque / revisar mínimo-máximo-compra
- **E-mail automático** (agendado) e **envio personalizado** (loja + período + destinatários)
- **Dashboard web** com estatísticas, listagem de faltas e disparo de relatórios

---

## Stack

| Camada | Tecnologia |
|--------|------------|
| Bot | Node.js, [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js), Puppeteer |
| API / Dashboard | Express, express-session |
| ERP | MySQL (views de produto, estoque, vendas) |
| Persistência | PostgreSQL |
| Relatórios | ExcelJS |
| E-mail | Nodemailer (SMTP) |
| IA (opcional) | OpenAI API — validação de mensagens |

---

## Arquitetura

![Diagrama de arquitetura](architecture.svg)

Dois processos recomendados (**PM2**): `bot-whatsapp` e `bot-dashboard`.

---

## Instalação (desenvolvimento)

```bash
git clone https://github.com/ORafaelPrado/bot-faltas-whatsapp.git
cd bot-faltas-whatsapp
npm install
cp .env.example .env
cp config/email-relatorio.example.json config/email-relatorio.json
# Edite .env, config.js (grupos/lojas) e destinatários de e-mail
```

### PostgreSQL

```bash
psql -U postgres -d bot_faltas -f sql/postgres/schema.sql
```

Migrations incrementais em `sql/postgres/migrate_*.sql`.

### Executar

```bash
npm start          # bot WhatsApp
npm run dashboard  # painel web
```

---

## Variáveis de ambiente

Veja `.env.example`. **Nunca** commite o arquivo `.env`.

Principais grupos:

- `DB_*` — conexão MySQL (ERP)
- `BOT_PG_*` — PostgreSQL
- `SMTP_*` — envio de e-mail
- `GRUPO_IDS` — grupos WhatsApp monitorados
- `OPENAI_API_KEY` — opcional

---

## Snapshot (conceito principal)

Cada falta grava um “retrato” dos dados comerciais **no instante do registro** (preço, estoque da loja, estoque do CD, média de vendas, etc.). O relatório de sexta-feira lê o snapshot — **não** o estoque atual do ERP — evitando divergência entre o dia da falta e o dia do relatório.

---

## Scripts úteis

```bash
npm run backfill-snapshot
node scripts/reprocessar-snapshot-faltas.js --backfill-campos --desde=2026-01-01 --dry-run
node scripts/reprocessar-snapshot-faltas.js --recalc-media-rapido --dry-run
```

---

## Estrutura do projeto

```
├── index.js              # Bot WhatsApp
├── server.js             # Dashboard / API REST
├── config.js             # Lojas ↔ grupos WhatsApp
├── database.js           # MySQL (ERP)
├── postgres.js           # CRUD faltas
├── faltaSnapshot.js      # Montagem do snapshot
├── snapshotBackground.js # Jobs assíncronos (média de vendas)
├── relatorio.js          # Geração Excel
├── relatorioEmail.js     # Agendamento e envio e-mail
├── public/               # Frontend do dashboard
├── sql/postgres/         # Schema e migrations
└── scripts/              # Backfill e diagnóstico
```

---

## Segurança

- Repositório **público**: não inclui `.env`, dumps SQL, sessões WhatsApp nem dados de produção
- Use `config/email-relatorio.example.json` como modelo
- IDs de grupo WhatsApp no `config.js` deste repo são **fictícios**

---

## Licença

**Todos os direitos reservados.** Este código é exibido apenas como portfolio.
Não é permitido usar, copiar, modificar, distribuir ou comercializar sem autorização prévia do autor.
Veja o arquivo [LICENSE](LICENSE).

---

## Autor

Desenvolvido como solução de automação comercial / varejo multi-loja.  
Rafael Prado — [LinkedIn](https://www.linkedin.com/in/orafaelprado/)
