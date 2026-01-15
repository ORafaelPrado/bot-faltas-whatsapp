#!/usr/bin/env bash
# Reinício diário às 04:00 (America/Sao_Paulo) — bot-whatsapp + bot-dashboard
# Uso na VPS: cd /opt/BOT-COMPRAS && bash scripts/configurar-restart-4h.sh

set -euo pipefail

DIR="${BOT_COMPRAS_DIR:-/opt/BOT-COMPRAS}"
TZ_CRON="${BOT_CRON_TZ:-America/Sao_Paulo}"
HORA="${BOT_CRON_HORA:-4}"
MIN="${BOT_CRON_MIN:-0}"
LOG="${BOT_CRON_LOG:-/var/log/bot-compras-restart-4h.log}"
MARKER="BOT-COMPRAS-restart-4h"
CRON_LINE="${MIN} ${HORA} * * * cd ${DIR} && $(command -v pm2) restart bot-whatsapp bot-dashboard >> ${LOG} 2>&1 # ${MARKER}"

if ! command -v pm2 >/dev/null 2>&1; then
  echo "❌ pm2 não encontrado no PATH"
  exit 1
fi

if [ ! -d "$DIR" ]; then
  echo "❌ Pasta não encontrada: $DIR"
  exit 1
fi

TMP=$(mktemp)
crontab -l 2>/dev/null | grep -v "$MARKER" | grep -v 'pm2 restart bot-whatsapp' >"$TMP" || true
{
  cat "$TMP"
  echo "CRON_TZ=${TZ_CRON}"
  echo "$CRON_LINE"
} | crontab -
rm -f "$TMP"

echo "✅ Cron configurado (${HORA}:$(printf '%02d' "$MIN") diário, fuso ${TZ_CRON})"
echo "   Comando: pm2 restart bot-whatsapp bot-dashboard"
echo "   Log: ${LOG}"
echo ""
echo "Verificar:"
echo "  crontab -l | tail -5"
echo ""
echo "Teste manual (opcional):"
echo "  pm2 restart bot-whatsapp bot-dashboard"
