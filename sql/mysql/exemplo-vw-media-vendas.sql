-- Exemplo: média de vendas (6 meses fechados) — ajuste nomes de view/colunas ao seu ERP

SELECT
  EMPFAT,
  CODITE,
  SUM(
    CASE
      WHEN TOTORI < 0 THEN QTDITE * -1
      ELSE QTDITE
    END
  ) AS total_unidades_vendidas,
  ROUND(
    SUM(
      CASE
        WHEN TOTORI < 0 THEN QTDITE * -1
        ELSE QTDITE
      END
    ) / 6,
    4
  ) AS media_mensal_6m
FROM VW_MEDIA_VENDAS_6M
WHERE CODITE = '00001'
  AND EMPFAT = '001'
  AND DTAENT >= DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 6 MONTH), '%Y-%m-01')
  AND DTAENT < DATE_FORMAT(CURDATE(), '%Y-%m-01')
GROUP BY EMPFAT, CODITE;
