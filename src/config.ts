import 'dotenv/config';
import path from 'node:path';

const dataDir = process.env.DATA_DIR || './data';

/** Inteiro > 0 vindo do ambiente; vazio, texto ou zero/negativo caem no padrao. */
function inteiroPositivo(v: string | undefined, padrao: number): number {
  const n = Math.trunc(Number(v));
  return v && Number.isFinite(n) && n > 0 ? n : padrao;
}

/**
 * v56: primeiro valor preenchido entre varios nomes de variavel, sem espacos nem aspas em volta
 * (paineis de deploy as vezes guardam `"valor"` ou `valor ` com espaco, e o servico lia como outro valor).
 */
export function envDeUmDestes(nomes: string[], env: Record<string, string | undefined> = process.env): { valor: string; nome: string | null } {
  for (const n of nomes) {
    const v = (env[n] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    if (v) return { valor: v, nome: n };
  }
  return { valor: '', nome: null };
}

/** URL do backup: sem barra no fim; sem https:// na frente, acrescenta. */
export function normalizarUrlBase(v: string): string {
  const u = v.replace(/\/+$/, '');
  return u && !/^https?:\/\//i.test(u) ? `https://${u}` : u;
}

const backupUrlEnv = envDeUmDestes(['BACKUP_BASE_URL', 'BACKUP_URL']);
const backupKeyEnv = envDeUmDestes(['BACKUP_API_KEY', 'BACKUP_PANEL_API_KEY', 'PANEL_API_KEY']);

export const config = {
  /** Versao — atualize a cada release. Exibida no cabecalho e em /health, sempre vinda do SERVIDOR. */
  appVersion: 'analytics v122 (2026-12-21)',

  port: Number(process.env.PORT || 3010),
  serviceApiKey: process.env.SERVICE_API_KEY || '',

  // Aplicativo PROPRIO deste servico no Mercado Livre (separado do tiny-pedidos-nf).
  mlClientId: process.env.ML_CLIENT_ID || '',
  mlClientSecret: process.env.ML_CLIENT_SECRET || '',
  mlRedirectUri: process.env.ML_REDIRECT_URI || 'http://localhost:3010/oauth/ml/callback',
  mlAuthUrl: 'https://auth.mercadolivre.com.br/authorization',
  mlTokenUrl: 'https://api.mercadolibre.com/oauth/token',
  mlApiBaseUrl: 'https://api.mercadolibre.com',

  // Analise de catalogo / Buy Box
  catalogScanMaxItems: Number(process.env.CATALOG_SCAN_MAX_ITEMS || 500),
  catalogScanIntervalHours: Number(process.env.CATALOG_SCAN_INTERVAL_HOURS || 6),

  // Analise de conversao (visitas x vendas)
  conversionMaxItems: Number(process.env.CONVERSION_MAX_ITEMS || 500),

  // Diagnostico de notas / candidatos a recriacao de anuncio
  /** v35: propostas de promocao do ML (Central de Promocoes). Leitura pura. */
  promocoesScanMaxItems: Number(process.env.PROMOCOES_SCAN_MAX_ITEMS || 500),
  /**
   * v39: liga a ADESAO a promocoes pelo painel (unica escrita no ML deste servico). Desligado,
   * o painel so simula. Precisa tambem da permissao de escrita de promocoes no app do ML.
   */
  promocoesEnabled: String(process.env.PROMOCOES_ENABLED || '').toLowerCase() === 'true',
  promocoesScanIntervalHours: Number(process.env.PROMOCOES_SCAN_INTERVAL_HOURS || 6),
  /** v57: quantas categorias da MCS entram na foto semanal do mercado (as com mais anuncios). */
  mercadoMaxCategorias: inteiroPositivo(process.env.MERCADO_MAX_CATEGORIAS, 8),
  /** v57: quantas fotos semanais guardar (26 = ~6 meses). */
  mercadoFotosRetencao: inteiroPositivo(process.env.MERCADO_FOTOS_RETENCAO, 26),
  /**
   * v67: radar de produtos viralizados (Shopee + AliExpress + buscas do ML). Credenciais das APIs
   * OFICIAIS de afiliados; sem elas a fonte fica desligada e o radar avisa.
   */
  shopeeAfiliadoAppId: envDeUmDestes(['SHOPEE_AFILIADO_APP_ID', 'SHOPEE_APP_ID']).valor,
  shopeeAfiliadoSecret: envDeUmDestes(['SHOPEE_AFILIADO_SECRET', 'SHOPEE_SECRET']).valor,
  aliexpressAppKey: envDeUmDestes(['ALIEXPRESS_APP_KEY']).valor,
  aliexpressAppSecret: envDeUmDestes(['ALIEXPRESS_APP_SECRET']).valor,
  aliexpressTrackingId: envDeUmDestes(['ALIEXPRESS_TRACKING_ID']).valor,
  /** v75: chave da YouTube Data API v3 (Google Cloud). Sem ela o radar nao consulta o YouTube. */
  youtubeApiKey: envDeUmDestes(['YOUTUBE_API_KEY', 'GOOGLE_API_KEY']).valor,
  /** v75: quantos produtos por tema vao ao YouTube (cada um custa 100 das 10.000 unidades diarias da chave). */
  radarYoutubePorTema: inteiroPositivo(process.env.RADAR_YOUTUBE_POR_TEMA, 5),
  /**
   * v108: mais vendidos do Google Shopping (Merchant API). Numero da conta do Merchant Center e o JSON da conta
   * de servico do Google Cloud (colado inteiro ou em base64). Sem os dois a fonte fica desligada.
   */
  googleMerchantId: envDeUmDestes(['GOOGLE_MERCHANT_ID', 'MERCHANT_CENTER_ID']).valor,
  googleMerchantCredencial: envDeUmDestes(['GOOGLE_MERCHANT_CREDENCIAL', 'GOOGLE_MERCHANT_CREDENTIALS']).valor,
  /** v108: e-mail (conta Google de gente, nao a de servico) usado so no registro do projeto na Merchant API. Opcional. */
  googleMerchantEmail: envDeUmDestes(['GOOGLE_MERCHANT_EMAIL']).valor,
  googleMerchantPais: String(process.env.GOOGLE_MERCHANT_PAIS || 'BR'),
  /** v108: ids de categorias do Google (taxonomia) para pedir a parte, alem das principais. Separados por virgula. */
  googleMerchantCategorias: String(process.env.GOOGLE_MERCHANT_CATEGORIAS || '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean).slice(0, 15),
  /** v108: quantas linhas do ranking pedir (vem intercalado: o 1o de cada categoria principal, depois o 2o...). */
  radarGoogleProdutos: inteiroPositivo(process.env.RADAR_GOOGLE_PRODUTOS, 2000),
  /** Quantos produtos pedir por termo em cada fonte. */
  radarProdutosPorTermo: inteiroPositivo(process.env.RADAR_PRODUTOS_POR_TERMO, 20),
  radarProdutosFotosRetencao: inteiroPositivo(process.env.RADAR_PRODUTOS_FOTOS_RETENCAO, 12),
  /** v46: antecedencia do "termina em breve", em dias. */
  promocoesAvisoDias: inteiroPositivo(process.env.PROMOCOES_AVISO_DIAS, 3),
  /** v46: quanto tempo um anuncio fica em "ficou sem promocao". */
  promocoesSemPromoDias: inteiroPositivo(process.env.PROMOCOES_SEM_PROMO_DIAS, 14),
  /** v46: retencao do historico de fotos de promocoes. */
  promocoesFotosRetencaoDias: inteiroPositivo(process.env.PROMOCOES_FOTOS_RETENCAO_DIAS, 180),
  ratingsScanMaxItems: Number(process.env.RATINGS_SCAN_MAX_ITEMS || 500),
  ratingsScanIntervalHours: Number(process.env.RATINGS_SCAN_INTERVAL_HOURS || 12),
  /** Nota minima aceitavel: abaixo disso o anuncio vira candidato. */
  ratingsMinScore: Number(process.env.RATINGS_MIN_SCORE || 4.5),
  /** Minimo de opinioes pra levar a nota a serio (evita agir por causa de 1 review ruim). */
  ratingsMinReviews: Number(process.env.RATINGS_MIN_REVIEWS || 3),

  // --- Tiny (API v3, OAuth2) ---
  // APLICATIVO PROPRIO deste servico, separado do que o tiny-pedidos-nf usa: se o Tiny invalidar
  // o refresh token anterior a cada renovacao, servicos compartilhando o app se derrubam — e um
  // deles emite nota fiscal.
  tinyClientId: process.env.TINY_CLIENT_ID || '',
  tinyClientSecret: process.env.TINY_CLIENT_SECRET || '',
  tinyRedirectUri: process.env.TINY_REDIRECT_URI || 'http://localhost:3010/oauth/tiny/callback',
  /** URLs configuraveis: nao consegui confirmar na documentacao (o Tiny bloqueia leitura
   * automatizada). Se o portal do Tiny mostrar endereços diferentes, ajuste por variavel. */
  tinyAuthUrl: process.env.TINY_AUTH_URL || 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/auth',
  tinyTokenUrl: process.env.TINY_TOKEN_URL || 'https://accounts.tiny.com.br/realms/tiny/protocol/openid-connect/token',
  tinyApiBaseUrl: (process.env.TINY_API_BASE_URL || 'https://api.tiny.com.br/public-api/v3').replace(/\/+$/, ''),
  /** Por quanto tempo o custo lido do Tiny e considerado valido. Custo muda pouco; cada consulta
   * e uma chamada ao ERP, e menos renovacao de token = menos risco de conflito. */
  custosValidadeHoras: Number(process.env.CUSTOS_VALIDADE_HORAS || 24),

  // --- v50: diagnostico de custos ---
  /** Backup do Tiny (mcs-backup-tiny): soma os XMLs das notas e devolve o imposto real das vendas e o
   * custo das importacoes por produto (GET /painel/api/impostos). Vazio = diagnostico sem imposto. */
  backupBaseUrl: normalizarUrlBase(backupUrlEnv.valor),
  /** A PANEL_API_KEY do backup (cabecalho x-api-key). v56: aceita tambem BACKUP_PANEL_API_KEY ou PANEL_API_KEY. */
  backupApiKey: backupKeyEnv.valor,
  /** v56: de qual variavel veio cada um (aparece no /health, sem o valor). */
  backupVariaveis: { url: backupUrlEnv.nome, chave: backupKeyEnv.nome },
  /** Diferenca (%) entre preco de custo e custo medio do Tiny, ou entre o custo do Tiny e o da nota de
   * importacao, a partir da qual o diagnostico aponta o produto. */
  custoDivergenciaPct: Number(process.env.CUSTO_DIVERGENCIA_PCT || 15),

  // --- v51: planejamento de compras (importacao) ---
  /** Dias entre fazer o pedido na China e a mercadoria estar disponivel para vender. */
  comprasPrazoDias: Number(process.env.COMPRAS_PRAZO_DIAS || 90),
  /** Quantos dias de venda cada pedido deve cobrir depois que chega. */
  comprasCoberturaDias: Number(process.env.COMPRAS_COBERTURA_DIAS || 90),
  /** Folga para atraso de navio, alfandega ou pico de venda. */
  comprasSegurancaDias: Number(process.env.COMPRAS_SEGURANCA_DIAS || 30),
  /** Acima de quantos dias de estoque o produto conta como excesso (dinheiro empatado). */
  comprasExcessoDias: Number(process.env.COMPRAS_EXCESSO_DIAS || 365),
  /** Meses completos de venda considerados, alem do mes corrente. */
  comprasMesesCompletos: Number(process.env.COMPRAS_MESES || 3),
  comprasValidadeHoras: Number(process.env.COMPRAS_VALIDADE_HORAS || 24),
  comprasMaxProdutos: Number(process.env.COMPRAS_MAX_PRODUTOS || 5000),
  comprasMaxEstoques: Number(process.env.COMPRAS_MAX_ESTOQUES || 3000),
  /** Pausa entre chamadas ao Tiny na coleta (o estoque e lido produto a produto). */
  comprasPausaTinyMs: Number(process.env.COMPRAS_PAUSA_TINY_MS || 700),

  // --- assistente (Telegram) ---
  /** 'anthropic' | 'openrouter'. Vazio = usa a chave que estiver configurada. */
  assistenteProvedor: process.env.ASSISTENTE_PROVEDOR || '',
  /** Id do modelo. Vazio funciona na Anthropic (ela pergunta a API); no OpenRouter e obrigatorio,
   * porque o catalogo tem centenas de modelos com precos e capacidades muito diferentes. */
  assistenteModelo: process.env.ASSISTENTE_MODELO || process.env.ANTHROPIC_MODEL || '',

  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicBaseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, ''),
  anthropicVersion: process.env.ANTHROPIC_VERSION || '2023-06-01',

  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  openrouterBaseUrl: (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
  /** Teto de idas e voltas com ferramentas numa pergunta. Segura pergunta que nao converge. */
  assistenteMaxPassos: Number(process.env.ASSISTENTE_MAX_PASSOS || 6),
  assistenteMaxTokens: Number(process.env.ASSISTENTE_MAX_TOKENS || 1500),

  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  /** Segredo no CAMINHO do webhook: sem ele o Telegram nem alcanca a rota. */
  telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
  /** Quem pode conversar com o bot. VAZIO = ninguem (o bot so informa o proprio chat id). */
  telegramChatIds: (process.env.TELEGRAM_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  /** Endereco publico deste servico — usado pra registrar o webhook no Telegram. */
  baseUrl: (process.env.BASE_URL || '').replace(/\/+$/, ''),

  // --- v58: aba Operacao (metricas dos anuncios por dia) ---
  /** Queda (%) de vendas, visitas ou conversao, contra o periodo anterior, que poe o anuncio na lista de atencao. */
  operacaoQuedaPct: inteiroPositivo(process.env.OPERACAO_QUEDA_PCT, 30),
  /** Minimo de unidades no periodo anterior para a queda de vendas contar (evita alarme de 2 para 1). */
  operacaoMinVendas: inteiroPositivo(process.env.OPERACAO_MIN_VENDAS, 5),
  /** Minimo de visitas para a queda de visitas ou de conversao contar. */
  operacaoMinVisitas: inteiroPositivo(process.env.OPERACAO_MIN_VISITAS, 100),
  /** Estoque para menos que estes dias de venda = estoque acabando. */
  operacaoEstoqueDias: inteiroPositivo(process.env.OPERACAO_ESTOQUE_DIAS, 15),
  /** Qualidade do anuncio (0-100) abaixo disto entra na lista. */
  operacaoQualidadeMin: inteiroPositivo(process.env.OPERACAO_QUALIDADE_MIN, 70),
  /** Sobra por venda (voce recebe − custo) abaixo deste % do preco = margem baixa. */
  operacaoMargemMinPct: inteiroPositivo(process.env.OPERACAO_MARGEM_MIN_PCT, 10),

  /** De quanto em quanto tempo a base local e alimentada com o que as varreduras acharam. */
  sincronizacaoIntervaloHoras: Number(process.env.SINCRONIZACAO_INTERVALO_HORAS || 6),

  // --- serie diaria (historico) ---
  /** Quantos dias de historico manter. 400 cobre um ano e a comparacao com o mesmo mes anterior. */
  historyRetencaoDias: Number(process.env.HISTORY_RETENCAO_DIAS || 400),

  /** Teto de envios novos consultados por varredura. A primeira execucao nao deve comer a cota
   * inteira do ML: pega os mais recentes e as proximas varreduras completam o passado. */
  fretesPorVarredura: Number(process.env.FRETES_POR_VARREDURA || 300),

  // --- reposicao de estoque ---
  /** Dias entre fazer o pedido e a mercadoria estar disponivel pra vender. */
  prazoEntregaDias: Number(process.env.PRAZO_ENTREGA_DIAS || 15),
  /** De quanto em quanto tempo voce faz pedido (7 = semanal, 15 = quinzenal). */
  cicloCompraDias: Number(process.env.CICLO_COMPRA_DIAS || 15),
  /** Nivel de servico em z-score: 1.65 ~ 95%. Maior = menos ruptura e mais capital parado. */
  nivelServicoZ: Number(process.env.NIVEL_SERVICO_Z || 1.65),

  dataDir,
  mlTokenStorePath: path.join(dataDir, 'ml-token.json'),
  catalogCompetitionCachePath: path.join(dataDir, 'catalog-competition-cache.json'),
  conversionCachePath: path.join(dataDir, 'conversion-cache.json'),
  ratingsCachePath: path.join(dataDir, 'listing-ratings-cache.json'),
  promocoesCachePath: path.join(dataDir, 'promocoes-cache.json'),
  promocoesHistoricoPath: path.join(dataDir, 'promocoes-adesoes.json'),
  /** v64: regras e rodadas da adesao automatica (liga/desliga pelo painel). */
  promocoesAutoPath: path.join(dataDir, 'promocoes-auto.json'),
  historyDir: path.join(dataDir, 'history'),
  tinyTokenStorePath: path.join(dataDir, 'tiny-token.json'),
  custosCachePath: path.join(dataDir, 'custos.json'),
  ultimosCustosPath: path.join(dataDir, 'custos-ultimos.json'),
  comprasCachePath: path.join(dataDir, 'compras.json'),
  /** v57: fotos semanais do mercado (mais vendidos + tendencias das categorias da MCS). */
  mercadoFotosPath: path.join(dataDir, 'mercado-fotos.json'),
  /** v67: fotos semanais do radar de produtos e os termos escolhidos no painel. */
  radarProdutosPath: path.join(dataDir, 'radar-produtos.json'),
};
