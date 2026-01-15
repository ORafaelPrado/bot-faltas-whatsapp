const OpenAI = require("openai");
require('dotenv').config();

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

async function validarFalta(texto) {
  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      temperature: 0,
      messages: [
        {
          role: "system",
          content: `
Analise a mensagem e responda APENAS em JSON no formato:
{"falta": true, "quantidade": 5}

Regras:
- "falta": true se a mensagem indica falta/ausência de produto, false se não indica
- "quantidade": número inteiro se a mensagem mencionar quantidade faltante, null se não mencionar

Considere como falta:
- falta
- zerado
- acabou
- sem estoque
- perdendo venda
- não temos
- precisa comprar
- cliente pediu e não tinha

Exemplos:
"Código 12345 zerado, precisamos de 10 unidades" → {"falta": true, "quantidade": 10}
"Código 50000 acabou" → {"falta": true, "quantidade": null}
"Bom dia pessoal" → {"falta": false, "quantidade": null}
"Código 333 faltando 4" → {"falta": true, "quantidade": 4}
`
        },
        { role: "user", content: texto }
      ]
    });

    const resposta = response.choices[0].message.content.trim();
    const json = JSON.parse(resposta);

    return {
      falta: json.falta === true,
      quantidade: json.quantidade || null
    };

  } catch {
    return { falta: false, quantidade: null };
  }
}

module.exports = { validarFalta };