// Analista de Marca — função de análise (roda no servidor da Vercel)
// Recebe o manual de marca + a peça, envia para o modelo de IA (Claude) com a skill
// "analista-de-marca" e devolve um relatório estruturado em JSON.

const fs = require('fs');
const path = require('path');
const clientes = require('../lib/clientes');

const MODELO = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const MAX_IMAGENS = 8;

function lerArquivo(relativo) {
  return fs.readFileSync(path.join(process.cwd(), relativo), 'utf8');
}

// Ferramenta que a IA usa para entregar o relatório num formato estruturado (JSON).
// Os modelos Claude mais novos não aceitam "forçar" uma ferramenta (tool_choice tipo "tool"),
// então usamos tool_choice "auto" e a instrução do prompt pede que ela seja usada.
const FERRAMENTA_RELATORIO = {
  name: 'registrar_analise',
  description: 'Registra o relatório final de conformidade da peça com o manual de marca.',
  input_schema: {
    type: 'object',
    properties: {
      marca_identificada: { type: 'string', description: 'Nome da marca segundo o manual.' },
      tipo_de_peca: { type: 'string', description: 'Ex.: post de feed, story, anúncio impresso, quadros de vídeo.' },
      resumo: { type: 'string', description: 'Parecer geral em 1 ou 2 frases curtas (no máximo 35 palavras).' },
      nota_geral: { type: 'integer', minimum: 0, maximum: 100 },
      veredito: { type: 'string', enum: ['Aprovada', 'Aprovada com ajustes', 'Reprovada'] },
      criterios: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            nome: { type: 'string' },
            peso: { type: 'integer' },
            nota: { type: 'integer', minimum: 0, maximum: 10 },
            status: { type: 'string', enum: ['conforme', 'parcial', 'não conforme', 'não avaliável'] },
            observacao: { type: 'string', description: 'O porquê do status, em no máximo 12 palavras, direto e específico, comparando a peça com o que o manual define (nomes de fontes, cores, regras). Ex.: "Usa outra fonte; o manual pede FinalSix." / "Formas do símbolo não conferem com o logo oficial." / "Azul fora da paleta; o manual pede #0057B8." Se conforme, diga em poucas palavras o que confere.' }
          },
          required: ['nome', 'peso', 'nota', 'status', 'observacao']
        }
      },
      problemas: {
        type: 'array',
        maxItems: 5,
        description: 'No máximo 5 problemas, os mais importantes primeiro. Junte desvios parecidos num só item.',
        items: {
          type: 'object',
          properties: {
            gravidade: { type: 'string', enum: ['alta', 'média', 'baixa'] },
            descricao: { type: 'string', description: 'O problema e onde ele aparece na peça, numa frase curta (no máximo 20 palavras).' },
            regra_do_manual: { type: 'string', description: 'Regra violada, resumida do manual (no máximo 15 palavras).' },
            como_corrigir: { type: 'string', description: 'Correção objetiva numa frase (no máximo 20 palavras).' }
          },
          required: ['gravidade', 'descricao', 'regra_do_manual', 'como_corrigir']
        }
      },
      pontos_de_cuidado: {
        type: 'array',
        maxItems: 3,
        description: 'Pontos de cuidado: coisas que estão dentro da marca mas podem ser melhoradas ou dar problema na veiculação (ex.: texto que o Instagram corta no grid do perfil). Não são erros e não reprovam a peça. Vazio se não houver.',
        items: {
          type: 'object',
          properties: {
            descricao: { type: 'string', description: 'O que merece cuidado e onde aparece na peça (no máximo 20 palavras).' },
            recomendacao: { type: 'string', description: 'Como melhorar, numa frase (no máximo 20 palavras).' }
          },
          required: ['descricao', 'recomendacao']
        }
      },
      limitacoes: { type: 'string', description: 'O que não pôde ser avaliado, em uma frase curta. Vazio se não houver.' }
    },
    required: ['marca_identificada', 'tipo_de_peca', 'resumo', 'nota_geral',
      'veredito', 'criterios', 'problemas', 'pontos_de_cuidado', 'limitacoes']
  }
};

function blocoImagem(img) {
  return { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } };
}
function blocoPdf(data) {
  return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ erro: 'Use POST.' });
  }
  const chave = process.env.ANTHROPIC_API_KEY;
  if (!chave) {
    return res.status(500).json({ erro: 'A chave da API (ANTHROPIC_API_KEY) não foi configurada na Vercel.' });
  }

  try {
    const { manual, peca, contexto } = req.body || {};
    if (!manual || !peca) {
      return res.status(400).json({ erro: 'Envie o manual de marca e a peça.' });
    }

    const skill = lerArquivo('skills/analista-de-marca/SKILL.md');
    const conteudo = [];
    let temLogosOficiais = false;

    // 1) Manual de marca
    conteudo.push({ type: 'text', text: '# MANUAL DE MARCA (fonte da verdade)' });
    if (manual.tipo === 'exemplo') {
      conteudo.push({ type: 'text', text: lerArquivo('dados/manual-exemplo-aurora-cafe.md') });
    } else if (manual.tipo === 'texto' && manual.texto) {
      conteudo.push({ type: 'text', text: String(manual.texto).slice(0, 60000) });
    } else if (manual.tipo === 'pdf' && manual.data) {
      conteudo.push(blocoPdf(manual.data));
    } else if (manual.tipo === 'cliente') {
      // Manual salvo no cadastro do cliente (Vercel Blob)
      const salvo = await clientes.carregarManual(manual.cliente, manual.senha);
      conteudo.push({ type: 'text', text: `Cliente cadastrado: ${salvo.nome}.` });
      conteudo.push(salvo.tipo === 'pdf' ? blocoPdf(salvo.data) : { type: 'text', text: salvo.texto });
      if (salvo.logos && salvo.logos.length) {
        conteudo.push({ type: 'text', text: `## LOGOS OFICIAIS DA MARCA (referência visual)\nAs ${salvo.logos.length} imagem(ns) a seguir são o logotipo oficial aprovado, enviadas pelo cliente. Elas são a referência para o desenho do logo: compare a peça com elas letra por letra (veja "Verificação do logotipo" na skill).` });
        salvo.logos.forEach((l, i) => {
          conteudo.push({ type: 'text', text: `Logo oficial ${i + 1}${l.nome ? ` (${l.nome})` : ''}:` });
          conteudo.push(blocoImagem(l));
        });
        temLogosOficiais = true;
      }
    } else {
      return res.status(400).json({ erro: 'Manual de marca inválido.' });
    }

    // 2) Peça
    // Plataforma de marca informada pelo usuário (estratégia: propósito, posicionamento, tom etc.)
    const ROTULOS_PLATAFORMA = { proposito: 'Propósito', missao: 'Missão', visao: 'Visão', valores: 'Valores', posicionamento: 'Posicionamento', diferencial: 'Proposta de valor e diferencial', persona: 'Público-alvo e persona', personalidade: 'Personalidade', fala: 'Tom de voz: como fala', naofala: 'Tom de voz: como não fala', promessa: 'Promessa da marca', territorio: 'Território e atributos' };
    const plataforma = (contexto && contexto.plataforma) || {};
    const linhasPlataforma = Object.entries(ROTULOS_PLATAFORMA)
      .filter(([k]) => plataforma[k])
      .map(([k, rotulo]) => `- ${rotulo}: ${String(plataforma[k]).slice(0, 1200)}`);
    if (linhasPlataforma.length) {
      conteudo.push({ type: 'text', text: '# PLATAFORMA DE MARCA (informada pelo usuário)\nUse como contexto estratégico: avalie se a mensagem, o tom e a imagem da peça estão coerentes com estes pontos. O manual continua sendo a fonte da verdade para regras visuais.\n' + linhasPlataforma.join('\n') });
    }
    conteudo.push({ type: 'text', text: '# PEÇA A SER ANALISADA' });
    let infoPeca = `Tipo de arquivo enviado: ${peca.tipo}.`;
    if (peca.tipo === 'video') {
      infoPeca += ` Estes são ${peca.imagens.length} quadros extraídos do vídeo, em ordem, nos segundos: ${(peca.tempos || []).join(', ')}. Duração total: ${peca.duracao || '?'} s. O áudio não foi enviado.`;
    }
    if (peca.largura && peca.altura) {
      infoPeca += ` Dimensões originais: ${peca.largura}×${peca.altura} px.`;
    }
    if (contexto && contexto.empresa) infoPeca += ` Empresa informada pelo usuário: ${String(contexto.empresa).slice(0, 120)}.`;
    if (contexto && contexto.segmento) infoPeca += ` Segmento de mercado: ${String(contexto.segmento).slice(0, 120)}.`;
    const marca = (contexto && contexto.marca) || {};
    const rotulosMarca = { publico: 'Público-alvo', site: 'Site ou Instagram', personalidade: 'Personalidade da marca (segundo o cliente)', concorrentes: 'Principais concorrentes' };
    for (const [campo, rotulo] of Object.entries(rotulosMarca)) {
      if (marca[campo]) infoPeca += ` ${rotulo}: ${String(marca[campo]).slice(0, 300)}.`;
    }
    if (contexto && contexto.tipoPeca) infoPeca += ` Tipo de peça informado pelo usuário: ${String(contexto.tipoPeca).slice(0, 80)}${contexto.detalhePeca ? ' (' + String(contexto.detalhePeca).slice(0, 200) + ')' : ''}. Avalie os requisitos do canal/formato para esse tipo.`;
    else if (contexto && contexto.detalhePeca) infoPeca += ` Detalhes da peça: ${String(contexto.detalhePeca).slice(0, 200)}.`;
    if (contexto && contexto.canal) infoPeca += ` Canal informado pelo usuário: ${contexto.canal}.`;
    if (contexto && contexto.observacoes) infoPeca += ` Sobre a empresa, segundo o usuário: ${String(contexto.observacoes).slice(0, 1500)}`;
    conteudo.push({ type: 'text', text: infoPeca });

    if (peca.tipo === 'pdf' && peca.data) {
      conteudo.push(blocoPdf(peca.data));
    } else if (Array.isArray(peca.imagens) && peca.imagens.length) {
      peca.imagens.slice(0, MAX_IMAGENS).forEach((img, i) => {
        if (peca.imagens.length > 1) conteudo.push({ type: 'text', text: `Quadro ${i + 1}:` });
        conteudo.push(blocoImagem(img));
      });
    } else {
      return res.status(400).json({ erro: 'Peça inválida.' });
    }

    // 3) Recorte ampliado da região do logo na peça (feito no navegador, quando foi possível localizar)
    const recortes = Array.isArray(peca.recorteLogo) ? peca.recorteLogo.filter((r) => r && r.data && r.mediaType === 'image/jpeg').slice(0, 2) : [];
    if (recortes.length) {
      conteudo.push({ type: 'text', text: 'Recorte ampliado da região onde o logo aparece na peça (gerado automaticamente a partir da imagem original, em alta resolução). Use-o para comparar o desenho das letras:' });
      recortes.forEach((r) => conteudo.push(blocoImagem(r)));
    }

    conteudo.push({
      type: 'text',
      text: 'Analise a peça seguindo rigorosamente a skill Analista de Marca. ' +
        (temLogosOficiais
          ? 'Antes de tudo, compare o logotipo da peça com as imagens oficiais do logo, letra por letra; se o desenho for diferente (outra fonte, sem os recortes ou detalhes característicos), o logotipo está errado. '
          : 'Confira com atenção o desenho do logotipo, não apenas o nome e a cor. ') +
        'Em cada critério, a observacao explica em uma linha curta por que a peça está ou não conforme, citando o que o manual pede (ex.: "Usa outra fonte; o manual pede FinalSix"). ' +
        'Se a imagem for um print de rede social, avalie só a peça (não a interface do app) e, se a legenda aparecer, avalie-a em Tom de voz e texto. Logo na embalagem do produto conta como presença de marca. Se tipografia ou cores diferentes do institucional parecerem vir do universo de uma linha de produto ou campanha, pondere em vez de reprovar (ex.: "Não é a fonte institucional, mas parece ser a da linha do produto; se for, está adequada"). ' +
        'Separe erros de pontos de cuidado: o que contraria o manual vai em problemas; o que está certo mas pode melhorar ou falhar na veiculação vai em pontos_de_cuidado, sem reprovar a peça por isso. ' +
        'Em posts de feed do Instagram, confira a área do grid do perfil: o grid mostra as miniaturas em 3:4, então um post 1:1 perde cerca de 12,5% de cada lateral e um 4:5 perde cerca de 3% de cada lateral. Texto, números, logo ou CTA nessas faixas aparecem cortados no perfil: registre como ponto de cuidado, dizendo o que é cortado. ' +
        'O relatório deve ser enxuto: frases curtas, no máximo 5 problemas (os mais importantes), sem repetir a mesma informação em critérios e problemas. ' +
        'Ao terminar, chame a ferramenta registrar_analise uma única vez com o relatório completo. Não escreva o relatório em texto: ele deve ir somente na ferramenta.'
    });

    const resposta = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': chave,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 16000,
        system: skill,
        tools: [FERRAMENTA_RELATORIO],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        output_config: { effort: 'medium' },
        messages: [{ role: 'user', content: conteudo }]
      })
    });

    const dados = await resposta.json();
    if (!resposta.ok) {
      const msg = (dados && dados.error && dados.error.message) || 'Erro ao chamar o analisador.';
      return res.status(502).json({ erro: msg });
    }

    if (dados.stop_reason === 'refusal') {
      return res.status(502).json({ erro: 'O analisador recusou este conteúdo. Tente com outra peça.' });
    }
    if (dados.stop_reason === 'max_tokens') {
      return res.status(502).json({ erro: 'A resposta ficou longa demais e foi cortada. Tente novamente.' });
    }

    const bloco = (dados.content || []).find((b) => b.type === 'tool_use' && b.name === 'registrar_analise');
    if (!bloco) {
      return res.status(502).json({ erro: 'O relatório não veio no formato esperado. Tente novamente.' });
    }
    return res.status(200).json({ relatorio: bloco.input, modelo: MODELO });
  } catch (e) {
    if (e instanceof clientes.ErroCliente) return res.status(e.status).json({ erro: e.message });
    return res.status(500).json({ erro: 'Erro interno: ' + e.message });
  }
};
