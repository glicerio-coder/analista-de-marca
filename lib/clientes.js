// Analista de Marca — cadastro de clientes
// Guarda o perfil (nome + senha protegida) e o manual de marca de cada cliente
// no Vercel Blob, num armazenamento PRIVADO (os arquivos não têm link público).
// A senha nunca é guardada: guardamos apenas um "hash" (scrypt) com sal aleatório.
//
// Manuais em PDF (até 100 MB) vão direto do navegador para o Blob (api/upload.js).
// Depois, UMA única vez, a IA lê o PDF inteiro e escreve as regras da marca em texto.
// Esse texto fica salvo e é ele que as análises usam (mais rápido e mais barato).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { put, get, del, issueSignedToken, presignUrl } = require('@vercel/blob');

const LIMITE_PDF = 100 * 1048576; // 100 MB
const LIMITE_TEXTO = 60000;       // caracteres (regras coladas)
const MODELO = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const API = 'https://api.anthropic.com/v1';

class ErroCliente extends Error {
  constructor(status, mensagem) { super(mensagem); this.status = status; }
}

// "Café Aurora Ltda." -> "cafe-aurora-ltda"  (a mesma regra existe no index.html)
function gerarCodigo(nome) {
  return String(nome || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
const caminhoPdfOriginal = (codigo) => `clientes/${codigo}/manual-original.pdf`;
const caminhoRegras = (codigo) => `clientes/${codigo}/manual.md`;
const caminhoPerfil = (codigo) => `clientes/${codigo}/perfil.json`;
const caminhoAnalise = (codigo, id) => `clientes/${codigo}/analises/${id}.json`;
const MAX_ANALISES = 60;
const caminhoLogo = (codigo, n) => `clientes/${codigo}/logos/logo-${n}.jpg`;
const MAX_LOGOS = 4;
// Manual de visitante sem cadastro: anonimos/<uuid>/manual.pdf (apagado depois da leitura)
const CAMINHO_ANONIMO = /^anonimos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/manual\.pdf$/;

function protegerSenha(senha, sal) {
  sal = sal || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(senha), sal, 32).toString('hex');
  return { sal, hash };
}

// Sessão: depois de entrar, o navegador guarda um token (não a senha) para continuar logado.
// O token é assinado com o hash da senha do cliente: trocar a senha invalida as sessões antigas.
const DIAS_SESSAO = 30;
function assinarSessao(perfil, validade) {
  return crypto.createHmac('sha256', perfil.hash).update(perfil.codigo + '.' + validade).digest('base64url');
}
function gerarSessao(perfil) {
  const validade = Date.now() + DIAS_SESSAO * 86400000;
  return 'sessao:' + validade + '.' + assinarSessao(perfil, validade);
}
function sessaoConfere(token, perfil) {
  const m = /^sessao:(\d+)\.([\w-]+)$/.exec(String(token));
  if (!m || Number(m[1]) < Date.now()) return false;
  const a = Buffer.from(m[2]), b = Buffer.from(assinarSessao(perfil, m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function senhaConfere(senha, perfil) {
  if (String(senha).startsWith('sessao:')) return sessaoConfere(senha, perfil);
  const { hash } = protegerSenha(senha, perfil.sal);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(perfil.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verificarArmazenamento() {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new ErroCliente(500, 'O armazenamento de clientes (Vercel Blob) ainda não foi ligado a este projeto na Vercel.');
  }
}

async function lerBlob(caminho) {
  const r = await get(caminho, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return null;
  return Buffer.from(await new Response(r.stream).arrayBuffer());
}

async function gravarBlob(caminho, conteudo, contentType) {
  await put(caminho, conteudo, { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType });
}

async function lerPerfil(codigo) {
  const buf = await lerBlob(caminhoPerfil(codigo));
  return buf ? JSON.parse(buf.toString('utf8')) : null;
}

function validarNovoCadastro(nome, senha) {
  nome = String(nome || '').trim().slice(0, 80);
  const codigo = gerarCodigo(nome);
  if (codigo.length < 2) throw new ErroCliente(400, 'Informe o nome do cliente.');
  if (String(senha || '').length < 6) throw new ErroCliente(400, 'A senha precisa ter pelo menos 6 caracteres.');
  return { nome, codigo };
}

async function autenticar(nome, senha) {
  verificarArmazenamento();
  const codigo = gerarCodigo(nome);
  const perfil = codigo ? await lerPerfil(codigo) : null;
  if (!perfil || !senhaConfere(senha || '', perfil)) {
    throw new ErroCliente(401, 'Cliente ou senha incorretos.');
  }
  return perfil;
}

// ---------- Dados opcionais da marca (contexto para a análise) ----------
const CAMPOS_MARCA = { segmento: 120, sobre: 1000, publico: 300, site: 200, email: 120, personalidade: 160, concorrentes: 300 };
function limparDadosMarca(marca) {
  const limpo = {};
  for (const [campo, max] of Object.entries(CAMPOS_MARCA)) {
    const v = String((marca && marca[campo]) || '').trim().slice(0, max);
    if (v) limpo[campo] = v;
  }
  return limpo;
}

// ---------- Upload direto do navegador: quem pode enviar o PDF? ----------
// Chamado por api/upload.js antes de liberar o envio. Só aceita o caminho do próprio cliente.
async function autorizarUpload(pathname, payloadTexto) {
  verificarArmazenamento();
  let payload = {};
  try { payload = JSON.parse(payloadTexto || '{}'); } catch (_) { /* ignora */ }
  if (payload.acao === 'anonimo') {
    // Visitante sem cadastro: só um caminho temporário e aleatório, apagado logo após a leitura
    if (!CAMINHO_ANONIMO.test(pathname)) throw new ErroCliente(400, 'Caminho de envio inválido.');
    return { allowedContentTypes: ['application/pdf'], maximumSizeInBytes: LIMITE_PDF, addRandomSuffix: false, allowOverwrite: false };
  }
  let codigo;
  if (payload.acao === 'cadastrar') {
    codigo = validarNovoCadastro(payload.nome, payload.senha).codigo;
    if (await lerPerfil(codigo)) throw new ErroCliente(409, 'Já existe um cliente com esse nome. Use "Entrar" ou escolha outro nome.');
  } else if (payload.acao === 'atualizar') {
    codigo = (await autenticar(payload.nome, payload.senha)).codigo;
  } else {
    throw new ErroCliente(400, 'Envio não autorizado.');
  }
  if (pathname !== caminhoPdfOriginal(codigo)) throw new ErroCliente(400, 'Caminho de envio inválido.');
  return {
    allowedContentTypes: ['application/pdf'],
    maximumSizeInBytes: LIMITE_PDF,
    addRandomSuffix: false,
    allowOverwrite: true
  };
}

// ---------- Leitura do PDF pela IA (uma única vez) ----------
const INSTRUCOES_EXTRACAO = `Você é um analista sênior de branding. Leia o manual de marca anexado por completo e escreva, em português, um "manual resumido" com TODAS as regras verificáveis numa peça de comunicação. Esse texto vai substituir o PDF nas próximas análises, então não deixe de fora nenhuma regra relevante.

Use exatamente estas seções em Markdown (## título), nesta ordem:
1. Identificação da marca (nome, essência, posicionamento em 2 a 3 frases)
2. Logotipo (versões permitidas e quando usar cada uma; descrição visual detalhada do símbolo e da tipografia do logo; cores do logo; área de proteção; tamanho mínimo; fundos permitidos; usos proibidos)
3. Paleta de cores (cada cor com nome e todos os códigos que o manual trouxer: HEX, RGB, CMYK, Pantone; papel de cada cor e proporções de uso; combinações proibidas)
4. Tipografia (famílias, pesos, hierarquia de uso, alternativas, o que é proibido)
5. Layout e composição (grid, margens, alinhamentos, hierarquia, assinatura)
6. Imagem, fotografia, ilustração e ícones (estilo, tratamento, o que evitar)
7. Tom de voz e texto (personalidade, como escrever, exemplos do que fazer e do que não fazer, regras de emojis, CTAs, caixa alta)
8. Regras por canal ou formato (redes sociais, impresso, vídeo, digital etc.)
9. Checklist de proibições (lista objetiva de tudo que o manual proíbe)

Regras: copie valores exatamente como estão no manual (códigos de cor, medidas, nomes de fontes). Não invente nada; se o manual não definir algo, escreva "Não especificado no manual". Indique a página quando ajudar. Seja completo e objetivo, sem introdução nem conclusão fora das seções.

Por fim, DEPOIS da seção 9, escreva um único bloco de código \`\`\`json com a plataforma de marca, neste formato exato:
{"proposito": "", "missao": "", "visao": "", "valores": "", "posicionamento": "", "diferencial": "", "persona": "", "personalidade": "", "fala": "", "naofala": "", "promessa": "", "territorio": "", "segmento": "", "cores": {"principal": "", "secundaria": ""}}
(proposito = propósito; diferencial = proposta de valor e diferencial; persona = público-alvo e persona; fala = como a marca fala; naofala = como a marca NÃO fala; territorio = território e atributos da marca; cores = as duas cores mais importantes da paleta institucional, em HEX no formato #RRGGBB: principal = a cor que mais identifica a marca, secundaria = a segunda cor de destaque. segmento = o segmento de mercado da marca em poucas palavras, de preferência um destes: Alimentos e bebidas, Beleza e cosméticos, Moda e acessórios, Saúde e bem-estar, Tecnologia, Educação, Varejo, Serviços financeiros, Imobiliário, Turismo e hotelaria. Se o manual só der RGB ou CMYK, converta para HEX. Não use branco nem preto, a não ser que sejam as únicas cores.)
Preencha cada campo com um resumo curto (até 300 caracteres), em português, SOMENTE se o manual trouxer essa informação de forma explícita. Se não trouxer, deixe a string vazia. Não deduza nem invente.`;

function cabecalhosAnthropic(extra) {
  const chave = process.env.ANTHROPIC_API_KEY;
  if (!chave) throw new ErroCliente(500, 'A chave da API (ANTHROPIC_API_KEY) não foi configurada na Vercel.');
  return { 'x-api-key': chave, 'anthropic-version': '2023-06-01', ...(extra || {}) };
}

async function enviarArquivoParaIA(pdf, nomeArquivo) {
  const tentar = async (extra) => {
    const form = new FormData();
    form.append('file', new Blob([pdf], { type: 'application/pdf' }), nomeArquivo || 'manual.pdf');
    const r = await fetch(`${API}/files`, { method: 'POST', headers: cabecalhosAnthropic(extra), body: form });
    return { r, dados: await r.json().catch(() => ({})) };
  };
  let { r, dados } = await tentar();
  if (!r.ok && r.status === 400) ({ r, dados } = await tentar({ 'anthropic-beta': 'files-api-2025-04-14' }));
  if (!r.ok) throw new ErroCliente(502, 'Não foi possível enviar o manual para leitura: ' + ((dados.error && dados.error.message) || r.status));
  return dados.id;
}

async function apagarArquivoDaIA(id) {
  try { await fetch(`${API}/files/${id}`, { method: 'DELETE', headers: cabecalhosAnthropic() }); } catch (_) { /* não é crítico */ }
}

async function extrairRegrasDoPdf(pdf, nomeArquivo) {
  const fileId = await enviarArquivoParaIA(pdf, nomeArquivo);
  try {
    const r = await fetch(`${API}/messages`, {
      method: 'POST',
      headers: cabecalhosAnthropic({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        model: MODELO,
        max_tokens: 16000,
        output_config: { effort: 'medium' },
        messages: [{ role: 'user', content: [
          { type: 'document', source: { type: 'file', file_id: fileId }, title: nomeArquivo || 'Manual de marca' },
          { type: 'text', text: INSTRUCOES_EXTRACAO }
        ] }]
      })
    });
    const dados = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (dados.error && dados.error.message) || ('código ' + r.status);
      throw new ErroCliente(502, 'Não foi possível ler o manual: ' + msg + '. Se o PDF tiver mais de 600 páginas, envie só as páginas principais.');
    }
    if (dados.stop_reason === 'refusal') throw new ErroCliente(502, 'O analisador recusou ler este manual.');
    const texto = (dados.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (texto.length < 200) throw new ErroCliente(502, 'Não foi possível extrair as regras do manual. Tente de novo.');
    return dados.stop_reason === 'max_tokens' ? texto + '\n\n(Resumo cortado por tamanho.)' : texto;
  } finally {
    await apagarArquivoDaIA(fileId);
  }
}

// ---------- Plataforma de marca extraída junto com as regras (mesma chamada à IA) ----------
const CAMPOS_PLATAFORMA = ['proposito', 'missao', 'visao', 'valores', 'posicionamento', 'diferencial', 'persona', 'personalidade', 'fala', 'naofala', 'promessa', 'territorio'];
const PEDIDO_JSON = INSTRUCOES_EXTRACAO.slice(INSTRUCOES_EXTRACAO.indexOf('{"proposito"'));
const HEX = /^#[0-9a-f]{6}$/i;
function limparCores(c) {
  const r = {};
  for (const k of ['principal', 'secundaria']) {
    let v = String((c && c[k]) || '').trim();
    if (/^#[0-9a-f]{3}$/i.test(v)) v = '#' + v.slice(1).split('').map((x) => x + x).join('');
    if (HEX.test(v)) r[k] = v.toUpperCase();
  }
  return r;
}
function limparPlataforma(p) {
  const r = {};
  for (const k of CAMPOS_PLATAFORMA) {
    const v = String((p && p[k]) || '').trim().slice(0, 1200);
    if (v) r[k] = v;
  }
  return r;
}
// Separa o bloco JSON final (plataforma) do texto das regras
function separarPlataforma(texto) {
  const m = String(texto).match(/```json\s*([\s\S]*?)```\s*(\(Resumo cortado por tamanho\.\))?\s*$/);
  if (!m) {
    const i = String(texto).lastIndexOf('```json'); // bloco cortado pelo limite de tamanho
    return { regras: i > 0 ? texto.slice(0, i).trim() : texto, plataforma: {}, cores: {} };
  }
  let plataforma = {}, cores = {}, segmento = '';
  try { const j = JSON.parse(m[1]); plataforma = limparPlataforma(j); cores = limparCores(j.cores); segmento = String(j.segmento || '').trim().slice(0, 60); } catch (_) { /* JSON inválido: ignora */ }
  return { regras: (texto.slice(0, m.index).trim() + (m[2] ? '\n\n' + m[2] : '')).trim(), plataforma, cores, segmento };
}
// Junta a plataforma do manual com a já salva, sem sobrescrever o que existe
function juntarPlataforma(atual, nova) {
  const r = { ...(atual || {}) };
  for (const [k, v] of Object.entries(nova || {})) if (!r[k]) r[k] = v;
  return r;
}

// ---------- Manual: PDF já enviado ao Blob, ou regras coladas ----------
async function prepararRegras(codigo, manual) {
  if (manual && manual.tipo === 'pdf-enviado') {
    const pdf = await lerBlob(caminhoPdfOriginal(codigo));
    if (!pdf) throw new ErroCliente(400, 'O PDF do manual não chegou ao armazenamento. Envie de novo.');
    if (pdf.subarray(0, 4).toString() !== '%PDF') throw new ErroCliente(400, 'O arquivo enviado não parece ser um PDF.');
    const nomeArquivo = String(manual.nomeArquivo || 'manual.pdf').slice(0, 120);
    const { regras, plataforma, cores } = separarPlataforma(await extrairRegrasDoPdf(pdf, nomeArquivo));
    return { regras, plataforma, cores, info: { origem: 'pdf', nomeArquivo, tamanho: pdf.length } };
  }
  if (manual && manual.tipo === 'texto' && manual.texto) {
    const regras = String(manual.texto).trim().slice(0, LIMITE_TEXTO);
    if (regras.length < 40) throw new ErroCliente(400, 'Cole as regras do manual (pelo menos algumas linhas).');
    return { regras, info: { origem: 'texto', nomeArquivo: 'regras coladas como texto' } };
  }
  throw new ErroCliente(400, 'Envie o manual de marca do cliente.');
}

async function salvarManual(perfil, { regras, info }) {
  await gravarBlob(caminhoRegras(perfil.codigo), regras, 'text/markdown; charset=utf-8');
  perfil.manual = { ...info, caminho: caminhoRegras(perfil.codigo), atualizadoEm: new Date().toISOString() };
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
}

// ---------- Logos oficiais (referência visual para comparar o desenho do logo) ----------
// O navegador já envia cada logo como JPEG (até ~1000 px), sobre um fundo que deixa o logo visível.
function validarLogos(logos) {
  if (!Array.isArray(logos) || !logos.length) throw new ErroCliente(400, 'Envie pelo menos uma imagem do logo oficial.');
  if (logos.length > MAX_LOGOS) throw new ErroCliente(400, `Envie no máximo ${MAX_LOGOS} imagens de logo.`);
  return logos.map((l) => {
    const buf = Buffer.from(String((l && l.data) || ''), 'base64');
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8;
    if (!jpeg || buf.length > 2 * 1048576) throw new ErroCliente(400, 'Imagem de logo inválida.');
    return { conteudo: buf, nome: String((l && l.nome) || 'logo').slice(0, 120) };
  });
}

async function gravarLogos(perfil, logos) {
  const validos = validarLogos(logos);
  perfil.logos = [];
  for (let i = 0; i < validos.length; i++) {
    const caminho = caminhoLogo(perfil.codigo, i + 1);
    await gravarBlob(caminho, validos[i].conteudo, 'image/jpeg');
    perfil.logos.push({ caminho, nome: validos[i].nome });
  }
}

async function lerLogos(perfil) {
  const lista = [];
  for (const l of perfil.logos || []) {
    const buf = await lerBlob(l.caminho);
    if (buf) lista.push({ mediaType: 'image/jpeg', data: buf.toString('base64'), nome: l.nome });
  }
  return lista;
}

async function atualizarLogos({ nome, senha, logos }) {
  const perfil = await autenticar(nome, senha);
  await gravarLogos(perfil, logos);
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return resumoPublico(perfil, null, await lerLogos(perfil));
}

function resumoPublico(perfil, regras, logos) {
  const m = perfil.manual || {};
  const r = { nome: perfil.nome, codigo: perfil.codigo, marca: perfil.marca || {}, plataforma: perfil.plataforma || {}, cores: perfil.cores || {}, temManual: !!perfil.manual, plataformaRevisada: (perfil.plataformaVersao || 0) >= VERSAO_PLATAFORMA, manual: { origem: m.origem, nomeArquivo: m.nomeArquivo, tamanho: m.tamanho, atualizadoEm: m.atualizadoEm } };
  r.analises = (perfil.analises || []).slice(0, MAX_ANALISES);
  r.sessao = gerarSessao(perfil);
  if (regras) r.regras = regras;
  r.logos = (logos || []).map((l) => ({ nome: l.nome, data: l.data }));
  return r;
}

async function cadastrar({ nome, senha, manual, logos, marca, plataforma }) {
  verificarArmazenamento();
  const dados = validarNovoCadastro(nome, senha);
  if (await lerPerfil(dados.codigo)) throw new ErroCliente(409, 'Já existe um cliente com esse nome. Use "Entrar" ou escolha outro nome.');
  // O manual é opcional no cadastro: sem ele, a conta guarda só os dados da marca
  const conteudo = manual ? await prepararRegras(dados.codigo, manual) : null;
  const perfil = { nome: dados.nome, codigo: dados.codigo, ...protegerSenha(senha), marca: limparDadosMarca(marca), criadoEm: new Date().toISOString() };
  if (Array.isArray(logos) && logos.length) await gravarLogos(perfil, logos);
  perfil.plataforma = juntarPlataforma(limparPlataforma(plataforma), conteudo && conteudo.plataforma);
  perfil.plataformaVersao = VERSAO_PLATAFORMA; // conta nova: já nasce sem o problema antigo
  if (conteudo && conteudo.cores) { perfil.cores = conteudo.cores; perfil.marcaExtraidaEm = new Date().toISOString(); }
  if (conteudo) await salvarManual(perfil, conteudo);
  else await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { ...resumoPublico(perfil, conteudo && conteudo.regras, await lerLogos(perfil)), plataformaDoManual: (conteudo && conteudo.plataforma) || {} };
}

// Link temporário (10 min) para o navegador baixar o PDF original do manual do cliente.
// Usado para extrair o logo oficial direto das páginas do manual.
async function linkDoManual(nome, senha) {
  const perfil = await autenticar(nome, senha);
  if (!perfil.manual || perfil.manual.origem !== 'pdf') {
    throw new ErroCliente(404, 'Este cliente não tem um manual em PDF salvo. Envie os logos manualmente.');
  }
  const pathname = caminhoPdfOriginal(perfil.codigo);
  const validUntil = Date.now() + 10 * 60 * 1000;
  const token = await issueSignedToken({ pathname, operations: ['get'], validUntil });
  const { presignedUrl } = await presignUrl(token, { operation: 'get', pathname, access: 'private', validUntil });
  return { url: presignedUrl, nomeArquivo: perfil.manual.nomeArquivo };
}

// Antes de enviar o PDF: confere se o nome está livre (cadastro novo)
async function verificarDisponivel(nome, senha) {
  verificarArmazenamento();
  const { codigo } = validarNovoCadastro(nome, senha);
  if (await lerPerfil(codigo)) throw new ErroCliente(409, 'Já existe um cliente com esse nome. Use "Entrar" ou escolha outro nome.');
  return { codigo };
}

async function entrar(nome, senha) {
  const perfil = await autenticar(nome, senha);
  if (!perfil.manual) return resumoPublico(perfil, '', await lerLogos(perfil));
  const buf = await lerBlob(perfil.manual.caminho);
  const ehPdfAntigo = perfil.manual.tipo === 'pdf'; // cadastro antigo: o arquivo salvo é o próprio PDF
  return resumoPublico(perfil, buf && !ehPdfAntigo ? buf.toString('utf8') : '', await lerLogos(perfil));
}

async function atualizarManual({ nome, senha, manual }) {
  const perfil = await autenticar(nome, senha);
  const conteudo = await prepararRegras(perfil.codigo, manual);
  perfil.plataforma = juntarPlataforma(perfil.plataforma, conteudo.plataforma);
  if (conteudo.cores) { perfil.cores = conteudo.cores; perfil.marcaExtraidaEm = new Date().toISOString(); }
  await salvarManual(perfil, conteudo);
  return { ...resumoPublico(perfil, conteudo.regras, await lerLogos(perfil)), plataformaDoManual: conteudo.plataforma || {} };
}

// Guarda na conta a plataforma de marca que a pessoa revisou ou digitou
async function salvarPlataforma({ nome, senha, plataforma }) {
  const perfil = await autenticar(nome, senha);
  perfil.plataforma = limparPlataforma(plataforma);
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { ok: true };
}

// Contas feitas antes desta versão: tira a plataforma e as cores do manual já salvo (uma vez só).
// Usa o resumo em texto do manual (chamada curta, sem reler o PDF).
async function extrairDoManual(perfil) {
  if (!perfil.manual) throw new ErroCliente(400, 'Esta conta ainda não tem manual salvo.');
  const buf = await lerBlob(perfil.manual.caminho);
  if (!buf) throw new ErroCliente(404, 'O manual deste cliente não foi encontrado.');
  const fonte = perfil.manual.tipo === 'pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } }
    : { type: 'text', text: '# Manual da marca (resumo)\n\n' + buf.toString('utf8') };
  const r = await fetch(`${API}/messages`, {
    method: 'POST',
    headers: cabecalhosAnthropic({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      model: MODELO,
      max_tokens: 3000,
      messages: [{ role: 'user', content: [fonte, { type: 'text', text: 'Com base no manual acima, escreva SOMENTE um bloco de código ```json neste formato exato:\n' + PEDIDO_JSON }] }]
    })
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) throw new ErroCliente(502, 'Não foi possível ler o manual: ' + ((dados.error && dados.error.message) || r.status));
  const texto = (dados.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return separarPlataforma('x\n' + texto.trim());
}
async function completarMarca({ nome, senha }) {
  const perfil = await autenticar(nome, senha);
  if (perfil.marcaExtraidaEm) return { plataformaDoManual: {}, cores: perfil.cores || {}, plataforma: perfil.plataforma || {} };
  const { plataforma, cores } = await extrairDoManual(perfil);
  perfil.plataforma = juntarPlataforma(perfil.plataforma, plataforma);
  perfil.cores = cores;
  perfil.marcaExtraidaEm = new Date().toISOString();
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { plataformaDoManual: plataforma, cores, plataforma: perfil.plataforma };
}
// Correção (uma vez por conta): versões anteriores do site podiam levar para uma conta a plataforma
// digitada em outra conta no mesmo navegador. Relê o manual DESTA conta e regrava a plataforma só com ele.
const VERSAO_PLATAFORMA = 2;
async function refazerPlataforma({ nome, senha }) {
  const perfil = await autenticar(nome, senha);
  if ((perfil.plataformaVersao || 0) >= VERSAO_PLATAFORMA) return { refeita: false, plataformaDoManual: {}, cores: perfil.cores || {}, plataforma: perfil.plataforma || {} };
  const { plataforma, cores } = await extrairDoManual(perfil);
  perfil.plataforma = juntarPlataforma({}, plataforma);
  if (cores && cores.principal) perfil.cores = cores;
  perfil.marcaExtraidaEm = new Date().toISOString();
  perfil.plataformaVersao = VERSAO_PLATAFORMA;
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { refeita: true, plataformaDoManual: plataforma, cores: perfil.cores || {}, plataforma: perfil.plataforma };
}

// Manual lido na etapa 02 da página (já em texto): guarda na conta que ainda não tem manual
async function salvarRegras({ nome, senha, regras, nomeArquivo, tamanho, cores, plataforma }) {
  const perfil = await autenticar(nome, senha);
  if (perfil.manual) return { cliente: resumoPublico(perfil, '', await lerLogos(perfil)), salvo: false };
  const texto = String(regras || '').trim().slice(0, LIMITE_TEXTO);
  if (texto.length < 40) throw new ErroCliente(400, 'Manual vazio.');
  perfil.plataforma = juntarPlataforma(perfil.plataforma, limparPlataforma(plataforma));
  const c = limparCores(cores);
  if (c.principal) perfil.cores = c;
  perfil.marcaExtraidaEm = new Date().toISOString();
  await salvarManual(perfil, { regras: texto, info: { origem: 'etapa', nomeArquivo: String(nomeArquivo || 'manual.pdf').slice(0, 120), tamanho: Number(tamanho) || undefined } });
  return { cliente: resumoPublico(perfil, texto, await lerLogos(perfil)), salvo: true };
}

// Usado pela análise: devolve as regras do cliente em texto e as imagens oficiais do logo.
async function carregarManual(nome, senha) {
  const perfil = await autenticar(nome, senha);
  if (!perfil.manual) throw new ErroCliente(400, 'Esta conta ainda não tem manual salvo. Anexe o manual na etapa 02 ou salve um em "Sua conta".');
  const buf = await lerBlob(perfil.manual.caminho);
  if (!buf) throw new ErroCliente(404, 'O manual deste cliente não foi encontrado. Envie o manual novamente.');
  // Cadastros antigos (antes desta versão) guardavam o PDF pequeno direto
  const logos = await lerLogos(perfil);
  if (perfil.manual.tipo === 'pdf') return { tipo: 'pdf', data: buf.toString('base64'), nome: perfil.nome, logos };
  return { tipo: 'texto', texto: buf.toString('utf8'), nome: perfil.nome, logos };
}

// Visitante sem cadastro: lê o PDF grande enviado ao Blob, devolve as regras em texto e apaga o arquivo.
async function lerManualAnonimo(caminho, nomeArquivo) {
  verificarArmazenamento();
  if (!CAMINHO_ANONIMO.test(String(caminho || ''))) throw new ErroCliente(400, 'Manual inválido.');
  try {
    const pdf = await lerBlob(caminho);
    if (!pdf) throw new ErroCliente(400, 'O PDF do manual não chegou ao armazenamento. Envie de novo.');
    if (pdf.subarray(0, 4).toString() !== '%PDF') throw new ErroCliente(400, 'O arquivo enviado não parece ser um PDF.');
    return separarPlataforma(await extrairRegrasDoPdf(pdf, String(nomeArquivo || 'manual.pdf').slice(0, 120)));
  } finally {
    try { await del(caminho); } catch (_) { /* se falhar, o arquivo fica órfão; não impede a análise */ }
  }
}


// ---------- Histórico de análises: cada conta guarda as próprias (relatório + miniatura da peça) ----------
async function salvarAnalise({ nome, senha, analise }) {
  const perfil = await autenticar(nome, senha);
  if (!analise || typeof analise !== 'object' || !analise.relatorio) throw new ErroCliente(400, 'Análise inválida.');
  const r = analise.relatorio;
  const previa = analise.previa || {};
  const imagens = (Array.isArray(previa.imagens) ? previa.imagens : []).filter((s) => typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(s)).slice(0, 4);
  const doc = {
    relatorio: r,
    modelo: String(analise.modelo || '').slice(0, 80),
    titulo: String(analise.titulo || '').slice(0, 160),
    tipoPeca: String(analise.tipoPeca || '').slice(0, 80),
    detalhePeca: String(analise.detalhePeca || '').slice(0, 300),
    previa: { tipo: String(previa.tipo || '').slice(0, 20), nome: String(previa.nome || '').slice(0, 200), imagens }
  };
  const json = JSON.stringify(doc);
  if (json.length > 2.5 * 1048576) throw new ErroCliente(413, 'Análise grande demais para guardar.');
  const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  await gravarBlob(caminhoAnalise(perfil.codigo, id), json, 'application/json');
  const mini = typeof analise.mini === 'string' && /^data:image\/jpeg;base64,/.test(analise.mini) && analise.mini.length < 20000 ? analise.mini : '';
  const item = { id, data: new Date().toISOString(), nota: Math.round(Number(r.nota_geral) || 0), veredito: String(r.veredito || '').slice(0, 40), titulo: doc.titulo, nomePeca: doc.previa.nome, mini };
  perfil.analises = [item, ...(perfil.analises || [])].slice(0, MAX_ANALISES);
  await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { analises: perfil.analises, item };
}
// Análises antigas, sem miniatura no índice: devolve a primeira imagem guardada de cada uma (o navegador reduz)
async function miniaturasAnalises({ nome, senha, ids }) {
  const perfil = await autenticar(nome, senha);
  const validos = new Set((perfil.analises || []).map((a) => a.id));
  const lista = (Array.isArray(ids) ? ids : []).map(String).filter((id) => validos.has(id)).slice(0, 12);
  const r = {};
  await Promise.all(lista.map(async (id) => {
    const buf = await lerBlob(caminhoAnalise(perfil.codigo, id)).catch(() => null);
    if (!buf) return;
    try { const doc = JSON.parse(buf.toString('utf8')); const img = doc.previa && doc.previa.imagens && doc.previa.imagens[0]; if (img) r[id] = img; } catch (_) { /* ignora */ }
  }));
  return { miniaturas: r };
}
// Guarda a miniatura no índice depois de gerada (para não pedir de novo)
async function guardarMiniaturas({ nome, senha, minis }) {
  const perfil = await autenticar(nome, senha);
  let n = 0;
  (perfil.analises || []).forEach((a) => {
    const m = minis && minis[a.id];
    if (!a.mini && typeof m === 'string' && /^data:image\/jpeg;base64,/.test(m) && m.length < 20000) { a.mini = m; n++; }
  });
  if (n) await gravarBlob(caminhoPerfil(perfil.codigo), JSON.stringify(perfil), 'application/json');
  return { guardadas: n };
}
async function abrirAnalise({ nome, senha, id }) {
  const perfil = await autenticar(nome, senha);
  if (!(perfil.analises || []).some((a) => a.id === id)) throw new ErroCliente(404, 'Análise não encontrada nesta conta.');
  const buf = await lerBlob(caminhoAnalise(perfil.codigo, id));
  if (!buf) throw new ErroCliente(404, 'Análise não encontrada.');
  return { analise: JSON.parse(buf.toString('utf8')) };
}

module.exports = { salvarAnalise, abrirAnalise, miniaturasAnalises, guardarMiniaturas, salvarPlataforma, completarMarca, refazerPlataforma, salvarRegras, separarPlataforma, lerManualAnonimo, linkDoManual, verificarDisponivel, atualizarLogos, cadastrar, entrar, atualizarManual, carregarManual, autorizarUpload, ErroCliente };
