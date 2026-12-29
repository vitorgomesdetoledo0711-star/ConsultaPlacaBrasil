// Servidor intermediário: a chave da API fica só aqui (arquivo .env). Node 20.12+.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e; // sem .env: modo de teste
}
const { API_BASE = 'https://wdapi2.com.br/v3', API_TOKEN, PORT = 3000 } = process.env;
const MOCK = !API_TOKEN;
// Fonte da consulta completa (Direct Data). O token vai na URL: nunca registrar o endereço no log.
const { DIRECTD_BASE = 'https://apiv3.directd.com.br/api', DIRECTD_TOKEN } = process.env;

const numero = (nome, padrao) => {
  const v = process.env[nome];
  if (v === undefined || v === '') return padrao;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${nome} deve ser um número maior ou igual a zero`);
  return n;
};
const LIMITE_POR_MINUTO = numero('LIMITE_POR_MINUTO', 10); // consultas por IP
const LIMITE_DIARIO = numero('LIMITE_DIARIO', 20); // chamadas à API por dia (UTC), somando todos
const LIMITE_DIARIO_COMPLETA = numero('LIMITE_DIARIO_COMPLETA', 5); // cada uma custa cerca de R$ 1,13
const CACHE_MS = numero('CACHE_MINUTOS', 7 * 24 * 60) * 60_000; // se mudar, ajustar o prazo em privacidade.html
const CACHE_COMPLETA_MS = 60 * 60_000; // curto: roubo, leilão e restrições mudam
const TIMEOUT_MS = numero('TIMEOUT_MS', 10_000);
const TIMEOUT_COMPLETA_MS = numero('TIMEOUT_COMPLETA_MS', 30_000);
const CACHE_MAX = 5000;
// Quantos proxies da hospedagem ficam na frente do servidor (0 = nenhum).
// Um número maior que o real permite ao cliente forjar o IP; menor faz todos parecerem o mesmo IP.
const PROXIES = numero('PROXIES', 0);

// Libera a consulta completa só para testes, enquanto não há compra pelo Google Play.
// Sem esta variável, a completa fica bloqueada. Remover antes de publicar.
const { CODIGO_TESTE } = process.env;
if (CODIGO_TESTE && CODIGO_TESTE.length < 12) throw new Error('CODIGO_TESTE precisa ter pelo menos 12 caracteres');
const resumo = (t) => crypto.createHash('sha256').update(t).digest();
const codigoCorreto = (c) => Boolean(CODIGO_TESTE && c) && crypto.timingSafeEqual(resumo(c), resumo(CODIGO_TESTE));

// Número do bloco de vídeo premiado no AdMob. Com ele, a consulta grátis exige a confirmação do Google.
// Só confirmações deste bloco valem: outras contas do AdMob também poderiam apontar para este servidor.
const BLOCO_VIDEO = (process.env.BLOCO_VIDEO || '').split('/').pop();
if (BLOCO_VIDEO && !/^\d+$/.test(BLOCO_VIDEO)) throw new Error('BLOCO_VIDEO deve ser o ID do bloco de anúncio do AdMob');
const { ADMOB_CHAVES = 'https://www.gstatic.com/admob/reward/verifier-keys.json' } = process.env;
const VIDEO_MS = 10 * 60_000; // validade da confirmação
const ESPERA_VIDEO_MS = 8_000; // a confirmação pode chegar um pouco depois do fim do vídeo

// Página exigida pela Play Store. Sem os dados do responsável, ela não é publicada.
const { RESPONSAVEL, EMAIL_CONTATO } = process.env;
const PRIVACIDADE = RESPONSAVEL && EMAIL_CONTATO
  ? fs.readFileSync(path.join(__dirname, 'privacidade.html'), 'utf8')
    .replaceAll('{{RESPONSAVEL}}', () => RESPONSAVEL).replaceAll('{{EMAIL}}', () => EMAIL_CONTATO)
  : null;

// Tudo em memória: zera ao reiniciar e não é compartilhado entre instâncias.
const acessos = new Map(); // ip -> quantidade no minuto atual
const cache = new Map(); // rota/placa -> { corpo, expira }
const emAndamento = new Map(); // rota/placa -> Promise
const videos = new Map(); // token do vídeo confirmado -> validade
const transacoes = new Map(); // confirmação já recebida -> validade
let dia = '';
let chamadasHoje = 0;
let completasHoje = 0;

setInterval(() => {
  acessos.clear();
  const agora = Date.now();
  for (const [chave, { expira }] of cache) if (expira <= agora) cache.delete(chave);
  for (const mapa of [videos, transacoes]) for (const [chave, expira] of mapa) if (expira <= agora) mapa.delete(chave);
}, 60_000).unref();

const ipDe = (req) => {
  const ips = (req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim());
  return (PROXIES && ips[ips.length - PROXIES]) || req.socket.remoteAddress;
};

const excedeuLimite = (ip) => {
  const n = (acessos.get(ip) || 0) + 1;
  acessos.set(ip, n);
  return n > LIMITE_POR_MINUTO;
};

const virarDia = () => {
  const hoje = new Date().toISOString().slice(0, 10);
  if (hoje !== dia) { dia = hoje; chamadasHoje = 0; completasHoje = 0; }
};

const reservarCompleta = () => {
  virarDia();
  if (completasHoje >= LIMITE_DIARIO_COMPLETA) return false;
  completasHoje++;
  return true;
};

const reservarChamada = () => {
  virarDia();
  if (chamadasHoje >= LIMITE_DIARIO) return false;
  chamadasHoje++;
  return true;
};

// Chaves públicas do Google: renovadas a cada 12 h ou quando surge uma desconhecida (no máximo 1 vez por minuto).
let chaves = new Map();
let chavesEm = -Infinity;
const chaveDoGoogle = async (id) => {
  const idade = Date.now() - chavesEm;
  if (idade > 12 * 3600_000 || (!chaves.has(id) && idade > 60_000)) {
    const r = await fetch(ADMOB_CHAVES, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    chaves = new Map((await r.json()).keys.map((k) => [String(k.keyId), k.pem]));
    chavesEm = Date.now();
  }
  return chaves.get(id);
};

// Recebe o aviso do AdMob de que um vídeo foi assistido. Devolve false se a assinatura não for do Google.
const confirmarVideo = async (consulta) => {
  const fim = consulta.lastIndexOf('&signature=');
  if (fim < 0) return false;
  const final = new URLSearchParams(consulta.slice(fim));
  const chave = await chaveDoGoogle(final.get('key_id'));
  if (!chave) return false;
  // A documentação não diz se a assinatura cobre o texto original ou decodificado; aceita os dois.
  // Os campos são lidos do MESMO texto que foi verificado, para não haver como trocá-los.
  const textos = [consulta.slice(0, fim)];
  try { textos.push(decodeURIComponent(textos[0])); } catch { /* só o original */ }
  const assinatura = Buffer.from(final.get('signature') || '', 'base64url');
  const texto = textos.find((x) => crypto.verify('sha256', Buffer.from(x), chave, assinatura));
  if (texto === undefined) return false;

  const dados = new URLSearchParams(texto);
  const token = dados.get('custom_data') || '';
  const transacao = dados.get('transaction_id');
  let quando = Number(dados.get('timestamp'));
  if (quando > 1e14) quando /= 1000; // o exemplo do Google está em microssegundos
  const valida = Math.abs(Date.now() - quando) < VIDEO_MS;
  if (dados.get('ad_unit') === BLOCO_VIDEO && valida && transacao && !transacoes.has(transacao) && /^[\w-]{16,64}$/.test(token)) {
    transacoes.set(transacao, Date.now() + 3 * VIDEO_MS);
    videos.set(token, Date.now() + VIDEO_MS);
  }
  return true;
};

// Gasta a confirmação do vídeo: cada uma vale uma consulta.
const usarVideo = async (token) => {
  if (!/^[\w-]{16,64}$/.test(token || '')) return false;
  const limite = Date.now() + ESPERA_VIDEO_MS;
  do {
    if (videos.get(token) > Date.now()) return videos.delete(token);
    await new Promise((r) => setTimeout(r, 250));
  } while (Date.now() < limite);
  return false;
};

// Campo enviado ao app -> campo em basico.dados. Só estes saem do servidor:
// a API também devolve motor e final do chassi, que não vão para o app.
const CAMPOS = {
  marca: 'marca', modelo: 'modelo', ano: 'ano', ano_modelo: 'anoModelo', cor: 'cor', combustivel: 'combustivel',
  tipo: 'tipo', origem: 'origem', municipio: 'municipio', uf: 'uf',
};

const extrairBasico = (dados) => {
  const saida = {};
  for (const [campo, nome] of Object.entries(CAMPOS)) {
    const v = dados[nome];
    if (['string', 'number'].includes(typeof v) && v !== '') saida[campo] = v;
  }
  return Object.keys(saida).length ? saida : null;
};

// A API pode devolver várias versões do veículo; "score" indica a mais provável.
const extrairPrecoFipe = (dados) => {
  if (!Array.isArray(dados)) return null;
  const [melhor] = dados.filter((d) => d?.valor).sort((x, y) => (y.score || 0) - (x.score || 0));
  return melhor ? melhor.valor + (melhor.mes_referencia ? ` (${melhor.mes_referencia})` : '') : null;
};

// Campo enviado ao app -> campo em retorno.veiculo. O nome e o documento do proprietário também vêm
// na resposta, mas NÃO saem do servidor: expor isso a qualquer pessoa com a placa põe o dono em risco.
const CAMPOS_COMPLETA = {
  situacao: 'situacaoVeiculo', marca: 'marca', modelo: 'modelo', ano: 'anoFabricacao', ano_modelo: 'anoModelo', cor: 'cor',
  combustivel: 'combustivel', tipo: 'tipo', especie: 'especie', categoria: 'categoria', carroceria: 'tipoCarroceria',
  origem: 'procedenciaVeiculo', municipio: 'municipio', uf: 'uf', chassi: 'chassi', renavam: 'renavam', motor: 'numeroMotor',
  cambio: 'numeroCambio', potencia: 'potencia', cilindrada: 'cilindrada', passageiros: 'capacidadedePassageiros',
  peso_bruto: 'pesoBrutoTotal', emissao_crlv: 'dataEmissaoCrlv', emissao_crv: 'dataEmissaoCrv',
};
const INDICADORES = {
  roubo_furto: 'rouboFurto', leilao: 'leilao', renajud: 'renajud', receita: 'rfb', renainf: 'renainf',
  comunicado_venda: 'comunicadoVenda', pendencia_emissao: 'pendenciaEmissao', recall: 'recall',
};

// A fonte manda números sem unidade, datas com hora zerada e "NãO APLICAVEL" em campos vazios.
const UNIDADES = { potencia: 'cv', cilindrada: 'cm³', peso_bruto: 't' };
const arrumar = (campo, x) => {
  const t = String(x ?? '').trim().replace(/ 00:00:00$/, '');
  if (!t || t === '0' || /^n[ãa]o aplic/i.test(t)) return null;
  return UNIDADES[campo] && /^[\d.]+$/.test(t) ? `${t.replace('.', ',')} ${UNIDADES[campo]}` : t;
};

const extrairCompleta = (retorno) => {
  const v = retorno?.veiculo;
  if (!v || typeof v !== 'object') return null;
  const veiculo = {};
  for (const [campo, nome] of Object.entries(CAMPOS_COMPLETA)) {
    const x = ['string', 'number'].includes(typeof v[nome]) ? arrumar(campo, v[nome]) : null;
    if (x) veiculo[campo] = x;
  }
  if (!Object.keys(veiculo).length) return null;
  const alertas = {};
  // Indicador ausente fica de fora: "Não" só quando a fonte respondeu isso.
  for (const [campo, nome] of Object.entries(INDICADORES)) {
    if (typeof v.indicadores?.[nome] === 'boolean') alertas[campo] = v.indicadores[nome] ? 'Sim' : 'Não';
  }
  if (typeof v.indicadorRemarcacaoChassi === 'boolean') alertas.chassi_remarcado = v.indicadorRemarcacaoChassi ? 'Sim' : 'Não';
  if (Array.isArray(v.restricoes)) {
    const lista = [...new Set(v.restricoes)].filter((x) => typeof x === 'string' && x.trim() && !/^(sem restri|nada consta|nenhuma)/i.test(x.trim()));
    alertas.restricao = lista.join('; ') || 'Nenhuma informada';
  }
  if (retorno.anoExercicio) veiculo.licenciamento = String(retorno.anoExercicio);
  return { ...alertas, ...veiculo };
};

const BASICO_EXEMPLO = { marca: 'EXEMPLO', modelo: 'Carro Teste', ano: 2020, ano_modelo: 2021, cor: 'Prata', municipio: 'São Paulo', uf: 'SP' };
const EXEMPLOS = {
  basico: BASICO_EXEMPLO,
  completa: { roubo_furto: 'Não', leilao: 'Sim', renajud: 'Não', recall: 'Não', restricao: 'Nenhuma informada', ...BASICO_EXEMPLO, preco_fipe: 'R$ 30.000,00', chassi: '9BWZZZ00000000000', renavam: '00000000000', motor: 'MOTOR000000' },
};

// O usuário vê uma mensagem simples; problemas de conta e token ficam só no log do servidor.
const erroDaApi = (status, corpo) => {
  const codigo = corpo?.codigo;
  console.error(`Erro da API: HTTP ${status}, codigo=${codigo}, request_id=${corpo?.request_id}`);
  if (codigo === 'placa_nao_encontrada') return { status: 404, corpo: { erro: 'Nenhum registro encontrado para esta placa.' } };
  if (codigo === 'placa_invalida') return { status: 400, corpo: { erro: 'Placa inválida' } };
  return { status: 503, corpo: { erro: 'Consulta indisponível no momento. Tente mais tarde.' } };
};

const chamarApi = async (rota, placa) => {
  if (!reservarChamada()) return { falha: { status: 503, corpo: { erro: 'Limite diário de consultas atingido. Tente amanhã.' } } };
  try {
    const r = await fetch(`${API_BASE}/${rota}/${placa}`, {
      headers: { Authorization: `Bearer ${API_TOKEN}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const resposta = await r.json();
    if (!r.ok || resposta?.error) return { falha: erroDaApi(r.status, resposta) };
    return { resposta };
  } catch (e) {
    if (e.name === 'TimeoutError') return { falha: { status: 504, corpo: { erro: 'A API demorou para responder. Tente novamente.' } } };
    return { falha: { status: 502, corpo: { erro: 'Falha ao consultar a API' } } };
  }
};

const dadosDe = (resposta, bloco) => (resposta?.[bloco]?.error ? null : resposta?.[bloco]?.dados);

const guardar = (chave, corpo, duracao) => {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(chave, { corpo, expira: Date.now() + duracao });
  return { status: 200, corpo };
};

const consultarCompleta = async (placa) => {
  const indisponivel = { status: 503, corpo: { erro: 'Consulta completa indisponível no momento. Entre 23h e 3h a fonte passa por manutenção.' } };
  if (!DIRECTD_TOKEN) {
    console.error('Defina DIRECTD_TOKEN para usar a consulta completa.');
    return indisponivel;
  }
  if (!reservarCompleta()) return { status: 503, corpo: { erro: 'Limite diário de consultas completas atingido. Tente amanhã.' } };
  let resposta;
  try {
    const r = await fetch(`${DIRECTD_BASE}/ConsultaVeicular?${new URLSearchParams({ Placa: placa, TOKEN: DIRECTD_TOKEN })}`, {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_COMPLETA_MS),
    });
    resposta = await r.json().catch(() => null);
    if (!r.ok) {
      console.error(`Erro da Direct Data: HTTP ${r.status}, resultadoId=${resposta?.metaDados?.resultadoId}, consulta=${resposta?.metaDados?.consultaUid}`);
      return r.status === 404 ? { status: 404, corpo: { erro: 'Nenhum registro encontrado para esta placa.' } } : indisponivel;
    }
  } catch (e) {
    console.error('Falha na Direct Data:', e.name);
    return e.name === 'TimeoutError' ? { status: 504, corpo: { erro: 'A fonte demorou para responder. Tente novamente em alguns minutos.' } } : indisponivel;
  }
  const dados = extrairCompleta(resposta?.retorno);
  if (!dados) {
    // Só os nomes dos campos: os valores podem ter dados pessoais.
    console.error(`Direct Data sem dados do veículo: resultadoId=${resposta?.metaDados?.resultadoId}, campos=${Object.keys(resposta?.retorno || {})}`);
    return { status: 404, corpo: { erro: 'Não encontramos dados para esta placa.' } };
  }
  // O preço FIPE vem da API Placas. Se falhar, o restante já pago é entregue mesmo assim.
  const preco = extrairPrecoFipe(dadosDe((await chamarApi('fipe', placa)).resposta, 'fipe'));
  if (preco) dados.preco_fipe = preco;
  return guardar(`completa/${placa}`, { placa, ...dados }, CACHE_COMPLETA_MS);
};

const consultarApi = async (rota, placa) => {
  if (rota === 'completa') return consultarCompleta(placa);
  const { falha, resposta } = await chamarApi(rota, placa);
  if (falha) return falha;
  if (resposta?.basico?.error) return erroDaApi(200, resposta.basico);
  const dados = extrairBasico(resposta?.basico?.dados || {});
  if (!dados) {
    console.error('Formato inesperado. Campos recebidos:', Object.keys(resposta || {}), Object.keys(resposta?.basico?.dados || {}));
    return { status: 502, corpo: { erro: 'Resposta inesperada da API' } };
  }
  return guardar(`${rota}/${placa}`, { placa, ...dados }, CACHE_MS);
};

const buscar = (rota, placa) => {
  const chave = `${rota}/${placa}`;
  const salvo = cache.get(chave);
  if (salvo && salvo.expira > Date.now()) return { status: 200, corpo: salvo.corpo };
  cache.delete(chave);
  // Pedidos simultâneos iguais compartilham uma única chamada.
  if (!emAndamento.has(chave)) {
    emAndamento.set(chave, consultarApi(rota, placa).finally(() => emAndamento.delete(chave)));
  }
  return emAndamento.get(chave);
};

http.createServer(async (req, res) => {
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') return send(405, { erro: 'Método não permitido' });
  // "encaminhamentos" ajuda a descobrir o valor de PROXIES na hospedagem.
  if (req.url === '/saude') return send(200, { ok: true, encaminhamentos: (req.headers['x-forwarded-for'] || '').split(',').filter(Boolean).length });
  if (req.url === '/privacidade') {
    if (!PRIVACIDADE) return send(503, { erro: 'Defina RESPONSAVEL e EMAIL_CONTATO no servidor.' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PRIVACIDADE);
  }
  if (req.url.startsWith('/admob?')) {
    try {
      return (await confirmarVideo(req.url.slice('/admob?'.length))) ? send(200, { ok: true }) : send(403, { erro: 'Assinatura inválida' });
    } catch (e) {
      console.error('Falha ao confirmar vídeo:', e.name);
      return send(503, { erro: 'Tente novamente' });
    }
  }
  const m = req.url.match(/^\/(basico|completa)\/([A-Za-z0-9]{7})$/);
  if (!m) return send(404, { erro: 'Rota ou placa inválida' });
  const rota = m[1];
  const placa = m[2].toUpperCase();
  if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(placa)) return send(400, { erro: 'Placa inválida' });
  if (excedeuLimite(ipDe(req))) return send(429, { erro: 'Muitas consultas. Aguarde um minuto.' });
  if (MOCK) return send(200, { placa, ...EXEMPLOS[rota], teste: true });
  // Só liberar depois de validar a compra do Google Play aqui no servidor.
  // Sem isso, qualquer pessoa faria consultas completas sem pagar.
  const codigo = req.headers['x-codigo-teste'];
  if (rota === 'completa' && !codigoCorreto(codigo)) {
    return send(403, { erro: codigo && CODIGO_TESTE ? 'Código de teste incorreto.' : 'A consulta completa ainda não está à venda.' });
  }
  const video = rota === 'basico' && BLOCO_VIDEO ? req.headers['x-video'] : null;
  if (video !== null && !(await usarVideo(video))) {
    return send(403, { erro: 'Não recebemos a confirmação do vídeo. Assista novamente.' });
  }
  const { status, corpo } = await buscar(rota, placa);
  // Se a consulta falhou, a pessoa não precisa ver outro vídeo para tentar de novo.
  if (video && status !== 200) videos.set(video, Date.now() + VIDEO_MS);
  send(status, corpo);
}).listen(PORT, () => console.log(`Porta ${PORT}${MOCK ? ' (modo de teste)' : ''}`));
