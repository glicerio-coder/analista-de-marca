// Analista de Marca — cadastro e acesso de clientes
// POST { acao: 'manual-anonimo' (caminho, nomeArquivo) | 'verificar' | 'cadastrar' | 'entrar' | 'atualizar' | 'logos' | 'link-manual', nome, senha, manual?, logos? }
// O cadastro com PDF pode levar de 1 a 3 minutos: a IA lê o manual inteiro uma vez.

const clientes = require('../lib/clientes');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Use POST.' });
  const { acao, nome, senha, manual, logos, caminho, nomeArquivo, marca, plataforma, regras, tamanho, cores, analise, id, ids, minis } = req.body || {};
  try {
    if (acao === 'cadastrar') {
      return res.status(201).json({ cliente: await clientes.cadastrar({ nome, senha, manual, logos, marca, plataforma }) });
    }
    if (acao === 'verificar') {
      return res.status(200).json(await clientes.verificarDisponivel(nome, senha));
    }
    if (acao === 'entrar') {
      return res.status(200).json({ cliente: await clientes.entrar(nome, senha) });
    }
    if (acao === 'salvar-analise') {
      return res.status(200).json(await clientes.salvarAnalise({ nome, senha, analise }));
    }
    if (acao === 'miniaturas') {
      return res.status(200).json(await clientes.miniaturasAnalises({ nome, senha, ids }));
    }
    if (acao === 'guardar-miniaturas') {
      return res.status(200).json(await clientes.guardarMiniaturas({ nome, senha, minis }));
    }
    if (acao === 'abrir-analise') {
      return res.status(200).json(await clientes.abrirAnalise({ nome, senha, id: String(id || '') }));
    }
    if (acao === 'plataforma') {
      return res.status(200).json(await clientes.salvarPlataforma({ nome, senha, plataforma }));
    }
    if (acao === 'salvar-regras') {
      return res.status(200).json(await clientes.salvarRegras({ nome, senha, regras, nomeArquivo, tamanho, cores, plataforma }));
    }
    if (acao === 'refazer-plataforma') {
      return res.status(200).json(await clientes.refazerPlataforma({ nome, senha }));
    }
    if (acao === 'completar-marca') {
      return res.status(200).json(await clientes.completarMarca({ nome, senha }));
    }
    if (acao === 'manual-anonimo') {
      return res.status(200).json(await clientes.lerManualAnonimo(caminho, nomeArquivo));
    }
    if (acao === 'link-manual') {
      return res.status(200).json(await clientes.linkDoManual(nome, senha));
    }
    if (acao === 'logos') {
      return res.status(200).json({ cliente: await clientes.atualizarLogos({ nome, senha, logos }) });
    }
    if (acao === 'atualizar') {
      return res.status(200).json({ cliente: await clientes.atualizarManual({ nome, senha, manual }) });
    }
    return res.status(400).json({ erro: 'Ação inválida.' });
  } catch (e) {
    if (e instanceof clientes.ErroCliente) return res.status(e.status).json({ erro: e.message });
    return res.status(500).json({ erro: 'Erro interno: ' + e.message });
  }
};
