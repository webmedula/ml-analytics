import { getConversion } from '../core/conversion';
import { getListingRatings } from '../core/listingRatings';
import { getCatalogCompetition } from '../core/catalogCompetition';
import { calcularReposicao } from '../core/replenishmentScan';
import { getMargem, refreshMargem } from '../core/margemScan';
import { obterDiagnostico } from '../core/diagnosticoCustos';
import { obterPlano, parametrosDaQuery } from '../core/compras';
import { margemDaVenda, ACAO_POR_ESTADO } from '../core/margem';
import { serieDoAnuncio, vendasPorDia, variacao } from '../core/history';
import { consultar, descreverEsquema } from '../db/banco';
import { filtrarPromocoes } from '../core/promocoesConsulta';
import { promocoesVencendo } from '../core/promocoesAcompanhamentoConsulta';
import { consultarOperacao } from '../core/operacao';
import { consultaBusca, consultaConcorrencia, consultaMaisVendidos, consultaRadar, consultaTendencias } from '../core/mercado';
import { consultarRadarDeProdutos } from '../core/radarProdutos';
import { pesquisarProduto } from '../core/pesquisaProduto';

/**
 * FERRAMENTAS DO ASSISTENTE.
 *
 * A IA nao ve os dados: ela escolhe qual funcao chamar e recebe o resultado pronto. Todo numero
 * que chega ao usuario saiu daqui, calculado pelo mesmo codigo que alimenta o painel.
 *
 * E de proposito. Mandar um resumo dos dados e pedir pra IA responder livremente parece mais
 * simples, mas com 193 anuncios o resumo nao cabe inteiro — e o que nao cabe o modelo tende a
 * completar sozinho. Numero inventado num painel de decisao e pior que nenhuma resposta.
 */

export interface DefinicaoDeFerramenta {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

const n2 = (v: number | null | undefined): number | null =>
  v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;

export const FERRAMENTAS: DefinicaoDeFerramenta[] = [
  {
    name: 'resumo_da_operacao',
    description:
      'Visao geral dos ultimos 30 dias: faturamento bruto e liquido, comissao, frete, unidades, ' +
      'quantos anuncios venderam e qual parte do faturamento tem custo cadastrado (e portanto margem calculavel). ' +
      'Use como primeira chamada quando a pergunta for ampla ("como estamos?", "resumo").',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'top_anuncios',
    description:
      'Ranking de anuncios. ordenar_por: liquido (faturamento apos comissao e frete), unidades (mais vendidos), ' +
      'margem (lucro em reais, apos o custo do produto), margem_percentual, conversao. ' +
      'ordem "menor" inverte o ranking — use pra achar os PIORES (ex.: margem negativa). ' +
      'Margem so existe pra anuncios com custo cadastrado no Tiny.',
    input_schema: {
      type: 'object',
      properties: {
        ordenar_por: { type: 'string', enum: ['liquido', 'unidades', 'margem', 'margem_percentual', 'conversao'] },
        ordem: { type: 'string', enum: ['maior', 'menor'] },
        limite: { type: 'integer', description: 'quantos anuncios (1 a 20, padrao 8)' },
      },
      required: ['ordenar_por'],
    },
  },
  {
    name: 'detalhe_do_anuncio',
    description:
      'Tudo que o sistema sabe de UM anuncio: vendas, visitas, conversao, comissao, frete, custo, margem, ' +
      'estoque, nota e situacao no Buy Box. Aceita o codigo MLB, o SKU ou um pedaco do titulo.',
    input_schema: {
      type: 'object',
      properties: { busca: { type: 'string', description: 'MLB..., SKU, ou parte do titulo' } },
      required: ['busca'],
    },
  },
  {
    name: 'reposicao_de_estoque',
    description:
      'O que precisa ser comprado: quanto, e em quantos dias rompe se nada for feito. ' +
      'urgencia filtra por rompido / critico / atencao / ok / parado.',
    input_schema: {
      type: 'object',
      properties: {
        urgencia: { type: 'string', enum: ['rompido', 'critico', 'atencao', 'ok', 'parado'] },
        limite: { type: 'integer' },
      },
    },
  },
  {
    name: 'notas_dos_anuncios',
    description:
      'Anuncios com nota baixa e se recriar o anuncio zeraria a pontuacao ou nao (opiniao presa ao catalogo ' +
      'nao zera). Use quando a pergunta for sobre avaliacao, nota, reputacao do anuncio.',
    input_schema: { type: 'object', properties: { limite: { type: 'integer' } } },
  },
  {
    name: 'buy_box',
    description:
      'Concorrencia de catalogo: onde o anuncio esta perdendo o Buy Box, por qual preco daria pra ganhar ' +
      'e quem esta ganhando. So vale pra anuncios de catalogo.',
    input_schema: {
      type: 'object',
      properties: { limite: { type: 'integer' }, apenas_perdendo: { type: 'boolean' } },
    },
  },
  {
    name: 'lacunas_de_custo',
    description:
      'Onde a margem nao pode ser calculada e por que: anuncio sem SKU, SKU que nao existe no Tiny, ou produto ' +
      'sem custo cadastrado. Ordenado por faturamento preso em cada lacuna. Use quando perguntarem por que ' +
      'a margem de algo esta faltando, ou o que preencher primeiro.',
    input_schema: { type: 'object', properties: { limite: { type: 'integer' } } },
  },
  {
    name: 'diagnostico_de_custos',
    description:
      'Diagnostico de custos dos produtos: quanto do faturamento tem custo confiavel, o imposto que saiu de fato ' +
      'nas notas de venda (lido do backup das NF-e), produtos com custo do Tiny longe da nota de importacao, ' +
      'preco de custo x custo medio divergentes, kits sem custo e os anuncios que mais faturam (um por linha, com SKU, ' +
      'custo, imposto, margem e os dados do ML: preco, preco em promocao, "voce recebe", tarifa, frete, visitas, vendas e ' +
      'conversao de 7 dias, estoque e qualidade). custoOrigem "manual" = custo digitado no painel no lugar do Tiny. Use para perguntas sobre custo, imposto, margem real ou se da para confiar na margem.',
    input_schema: { type: 'object', properties: { limite: { type: 'integer' } } },
  },
  {
    name: 'planejamento_de_compras',
    description:
      'Planejamento da proxima importacao, por produto (SKU), somando todas as lojas (ML, Shopee, TikTok): ' +
      'estoque do Tiny, vendas por mes tiradas das notas fiscais do backup (kit conta nos componentes), dias ' +
      'de estoque, data limite para pedir, quantidade sugerida, investimento e dinheiro parado em produto ' +
      'sem giro. Use para perguntas sobre o que comprar, o que vai faltar, estoque parado ou excesso. ' +
      'Prazo de importacao, cobertura e folga em dias podem ser trocados (padrao 90/90/30).',
    input_schema: {
      type: 'object',
      properties: {
        situacao: { type: 'string', description: 'filtra: em_falta, pedir_ja, pedir_em_breve, ok, excesso, parado, sem_estoque_lido' },
        prazo: { type: 'integer', description: 'dias do pedido na China ate poder vender' },
        cobertura: { type: 'integer', description: 'dias de venda que o pedido deve cobrir' },
        seguranca: { type: 'integer', description: 'dias de folga' },
        limite: { type: 'integer' },
      },
    },
  },
  {
    name: 'esquema_do_banco',
    description:
      'Mostra as tabelas e colunas da base local, com quantas linhas cada uma tem. Chame ANTES de ' +
      'escrever qualquer SQL — sem ver o esquema voce inventa nome de coluna e a consulta falha.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'consultar_sql',
    description:
      'Roda um SELECT na base local e devolve as linhas. Use para qualquer pergunta que as outras ' +
      'ferramentas nao respondem: comparar periodos, agrupar por SKU ou familia, ver sazonalidade, ' +
      'cruzar custo com venda. A tabela `vendas` tem uma linha por (pedido, anuncio) com data, e ' +
      'acumula historico alem da janela de 30 dias. Somente SELECT; um comando por consulta. ' +
      'Deixe o SQLite fazer a conta (SUM, AVG, GROUP BY) em vez de somar voce mesmo.',
    input_schema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SELECT ... (ou WITH ... SELECT)' },
        limite: { type: 'integer', description: 'maximo de linhas devolvidas (padrao 50)' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'historico_do_anuncio',
    description:
      'Serie diaria de um anuncio e a tendencia (esta subindo ou caindo). Precisa de dias acumulados: o ' +
      'sistema guarda um retrato por dia, entao logo apos a instalacao ainda ha pouca serie.',
    input_schema: {
      type: 'object',
      properties: { itemId: { type: 'string' }, dias: { type: 'integer' } },
      required: ['itemId'],
    },
  },
  {
    name: 'promocoes_do_ml',
    description:
      'Propostas de promocao que o Mercado Livre oferece para os anuncios (oferta relampago, campanhas como 11.11, ' +
      'co-participacao em que o ML banca parte do desconto / reduz a tarifa). Para cada uma: preco proposto, desconto, ' +
      'quanto o ML banca, e uma ESTIMATIVA de quanto voce recebe por venda comparado ao preco de hoje (diferencaPorVenda ' +
      'negativa = abre mao desse valor por venda) e o LUCRO por venda depois do custo do produto e do imposto (lucroPorVenda; daPrejuizo=true quando fica negativo — avise antes de sugerir aderir). apenas_prejuizo=true traz so as que dao prejuizo. apenas_novas=true traz so as que apareceram nas ultimas horas (padrao 24). ' +
      'situacao: proposta (padrao, ainda nao aderiu), ativa (define o preco agora), programada (aderiu, ainda nao vale), participando (ativa ou programada) ou todas. Somente leitura: nao adere a nada.',
    input_schema: {
      type: 'object',
      properties: {
        apenas_novas: { type: 'boolean' },
        horas: { type: 'integer', description: 'janela do apenas_novas, em horas (padrao 24)' },
        situacao: { type: 'string', enum: ['proposta', 'ativa', 'programada', 'participando', 'todas'] },
        tipo: { type: 'string', description: 'filtra por tipo do ML: LIGHTNING, DEAL, SMART, PRICE_MATCHING, MARKETPLACE_CAMPAIGN...' },
        apenas_ml_banca: { type: 'boolean', description: 'so as propostas em que o ML banca parte do desconto' },
        busca: { type: 'string', description: 'MLB ou parte do titulo' },
        limite: { type: 'integer', description: '1 a 30, padrao 10' },
        apenas_prejuizo: { type: 'boolean', description: 'so as propostas que dao prejuizo por venda' },
      },
    },
  },
  {
    name: 'promocoes_vencendo',
    description:
      'Acompanhamento das promocoes que JA participam: (1) terminaEmBreve: promocao ativa que acaba nos proximos `dias` ' +
      '(prazo "termina hoje"/"falta N dias", propostas abertas para substituir; coberta=true quando ha programada logo em seguida); ' +
      '(2) ficouSemPromocao: anuncio que tinha promocao ativa/programada e agora nao tem nenhuma; (3) semDataDeFim: ativa sem data de fim informada. ' +
      'resumoEmTexto vem pronto para mandar (sem as cobertas e sem as sem-data); null quando nao ha nada a avisar. ' +
      'Somente leitura: NAO adere a nada nem renova promocao.',
    input_schema: {
      type: 'object',
      properties: {
        dias: { type: 'integer', description: 'antecedencia do "termina em breve", em dias (padrao: configuracao, 3)' },
        limite: { type: 'integer', description: 'itens por lista, 1 a 30, padrao 10' },
      },
    },
  },
  {
    name: 'mercado_mais_vendidos',
    description:
      'MERCADO (fora dos nossos anuncios): os 20 mais vendidos de uma categoria do Mercado Livre, na ordem da lista ' +
      'de mais vendidos do ML, com titulo, preco e nosso=true quando o produto e da MCS. categoria aceita o id (MLB1234) ' +
      'ou um nome/produto em texto ("luminaria de led"), que o ML converte na categoria. Sem categoria, devolve as ' +
      'categorias em que a MCS mais anuncia. O ML NAO informa quantas unidades cada um vendeu.',
    input_schema: {
      type: 'object',
      properties: { categoria: { type: 'string' }, limite: { type: 'integer', description: '1 a 20' } },
    },
  },
  {
    name: 'mercado_tendencias',
    description:
      'MERCADO: o que as pessoas estao buscando no Mercado Livre nesta semana (termos que mais cresceram, mais buscados ' +
      'e populares), no ML inteiro ou numa categoria (id ou texto). Bom para ideia de produto novo e palavras para titulo.',
    input_schema: { type: 'object', properties: { categoria: { type: 'string' } } },
  },
  {
    name: 'mercado_concorrencia',
    description:
      'MERCADO: todos os vendedores de um produto de catalogo do ML, do mais barato ao mais caro, com frete gratis, Full, ' +
      'tipo (Classico/Premium), quem esta ganhando agora e a diferenca do nosso preco para o menor. Informe anuncio ' +
      '(nosso MLB...) ou produto (id de catalogo, que vem do mercado_mais_vendidos ou mercado_busca). So funciona para ' +
      'produtos de catalogo; para os outros use mercado_busca.',
    input_schema: {
      type: 'object',
      properties: { anuncio: { type: 'string' }, produto: { type: 'string' }, limite: { type: 'integer', description: '1 a 40' } },
    },
  },
  {
    name: 'mercado_busca',
    description:
      'MERCADO: procura um produto no Mercado Livre como um cliente faria ("quanto custa X?", "quem vende Y?"). Se a busca ' +
      'normal estiver bloqueada para este app, procura no catalogo do ML (fonte diz qual foi usada).',
    input_schema: {
      type: 'object',
      properties: { termo: { type: 'string' }, limite: { type: 'integer', description: '1 a 30' } },
      required: ['termo'],
    },
  },
  {
    name: 'mercado_radar',
    description:
      'MERCADO: radar semanal das categorias da MCS. Compara a foto desta semana com a anterior: nossos produtos na lista ' +
      'de mais vendidos (subiu/caiu/saiu), quem entrou na lista, quem subiu forte e buscas em alta. resumoEmTexto vem pronto. ' +
      'A foto e tirada toda segunda de manha; use para "o que mudou no mercado?".',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'radar_produtos',
    description:
      'RADAR DE PRODUTOS (v67): ideias de produto NOVO para vender, que a MCS ainda nao vende. Cruza os mais vendidos da Shopee, ' +
      'os mais vendidos e as buscas em alta do Mercado Livre, as visualizacoes de videos recentes no YouTube e os mais pedidos da ' +
      'AliExpress (preco na origem), por tema ' +
      '(pet, casa, cozinha...). Cada ideia traz pontos (0-100), em quantas fontes apareceu, os sinais e os precos. ' +
      'Foto semanal (segunda de manha). resumoEmTexto vem pronto. Use para "o que esta viralizando?", "que produto novo vale a pena?".',
    input_schema: {
      type: 'object',
      properties: {
        tema: { type: 'string', description: 'filtra por tema (ex.: pet). Vazio = todos.' },
        limite: { type: 'integer', description: 'quantas ideias (padrao 15)' },
      },
    },
  },
  {
    name: 'pesquisar_produto',
    description:
      'PESQUISA NA HORA (v107), para QUALQUER produto ou termo, fora dos temas fixos do radar: procura agora nas fontes oficiais ' +
      'ligadas, todas de uma vez: Shopee (mais vendidos do termo, com preco, vendidos e nota), Mercado Livre (mais vendidos e buscas ' +
      'em alta da categoria do termo), AliExpress (preco na origem, se ligada) e YouTube (videos do ultimo mes sobre o termo, com ' +
      'visualizacoes). Tambem cruza as fontes e da pontos (0-100) como o radar. Use para "pesquisa X na Shopee", "X esta vendendo?", ' +
      '"quanto custa X fora do ML?", "tem video de X?". Demora uns segundos; o mesmo termo fica guardado por 6 horas. ' +
      'A Shopee informa vendidos acumulados (desde que o anuncio existe), nao por semana.',
    input_schema: {
      type: 'object',
      properties: {
        termo: { type: 'string', description: 'o produto ou assunto, em portugues (ex.: "tapete higienico pet")' },
        limite: { type: 'integer', description: 'itens por lista, 1 a 20, padrao 8' },
      },
      required: ['termo'],
    },
  },
  {
    name: 'operacao_geral',
    description:
      'OPERACAO (v58): painel geral da loja no ML num periodo (7 ou 30 dias, terminando ontem) contra o periodo anterior: ' +
      'faturamento, pedidos, unidades, ticket medio, visitas, conversao, comissao, frete, liquido e lucro (so onde ha custo). ' +
      'Traz tambem a saude dos anuncios (qualidade media, experiencia com problema, perdendo no catalogo, sem estoque, ' +
      'estoque Full x deposito) e quantos anuncios estao em cada motivo de atencao. Use para "como foi a semana/o mes?".',
    input_schema: {
      type: 'object',
      properties: { dias: { type: 'integer', description: 'tamanho do periodo: 7 (padrao) ou 30' } },
    },
  },
  {
    name: 'anuncios_precisando_atencao',
    description:
      'OPERACAO (v58): anuncios que precisam de atencao, o mais grave primeiro, com o motivo e o que fazer. Motivos: ' +
      'sem_estoque, estoque_acabando, margem_negativa, margem_baixa, perdendo_catalogo, vendas_caindo, visitas_caindo, ' +
      'conversao_caindo, conversao_baixa, experiencia_ruim, qualidade_baixa. Compara o periodo (7 ou 30 dias) com o anterior.',
    input_schema: {
      type: 'object',
      properties: {
        dias: { type: 'integer', description: '7 (padrao) ou 30' },
        motivo: { type: 'string', description: 'filtra por um dos motivos acima' },
        limite: { type: 'integer', description: 'quantos anuncios (1 a 30, padrao 10)' },
      },
    },
  },
];

const limitar = (v: unknown, padrao: number, teto = 20): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(teto, Math.max(1, Math.trunc(n))) : padrao;
};

/** Junta margem + conversao num registro so, que e o que quase toda pergunta precisa. */
async function linhas() {
  const m = getMargem() ?? (await refreshMargem());
  const conv = getConversion();
  const porItem = new Map((conv?.items ?? []).map((c) => [c.itemId, c]));

  return m.anuncios.map((a) => {
    const c = porItem.get(a.itemId);
    const { margem, percentual } = margemDaVenda(a.liquido, a.custo, a.unidades);
    return {
      itemId: a.itemId,
      titulo: a.titulo,
      sku: a.sku,
      unidades: a.unidades,
      liquido: n2(a.liquido),
      custoUnitario: a.custo,
      margem,
      margemPercentual: percentual,
      semMargemPorque: margem == null ? ACAO_POR_ESTADO[a.estado] : null,
      visitas30: c?.visitas30 ?? null,
      conversao30: c?.conversao30 ?? null,
      estoque: c?.disponivel ?? null,
    };
  });
}

export async function executarFerramenta(nome: string, entrada: any): Promise<unknown> {
  switch (nome) {
    case 'resumo_da_operacao': {
      const conv = getConversion();
      const m = getMargem() ?? (await refreshMargem());
      const todas = await linhas();
      const comMargem = todas.filter((l) => l.margem != null);

      return {
        periodo: 'ultimos 30 dias',
        atualizadoEm: m.atualizadoEm,
        faturamentoBruto: n2(conv?.bruto30 ?? null),
        comissaoDoMl: n2(conv?.comissao30 ?? null),
        fretePagoPeloVendedor: n2(conv?.frete30 ?? null),
        liquidoAposComissaoEFrete: n2(todas.reduce((t, l) => t + (l.liquido ?? 0), 0)),
        // Enquanto houver envio por consultar, o frete esta subestimado e o liquido, otimista.
        freteIncompleto: conv?.fretesPendentes ? `${conv.fretesPendentes} envio(s) ainda nao consultados — o frete real e maior` : null,
        unidadesVendidas: todas.reduce((t, l) => t + l.unidades, 0),
        anunciosQueVenderam: todas.filter((l) => l.unidades > 0).length,
        anunciosAtivos: todas.length,
        lucroApurado: n2(comMargem.reduce((t, l) => t + (l.margem ?? 0), 0)),
        avisoSobreOLucro:
          `O lucro acima cobre apenas ${m.resumo.coberturaPorLiquido}% do faturamento — o resto esta em anuncios ` +
          'sem custo cadastrado. Nao e o lucro total da operacao.',
        coberturaDeCusto: { porAnuncio: `${m.resumo.cobertura}%`, porFaturamento: `${m.resumo.coberturaPorLiquido}%` },
      };
    }

    case 'top_anuncios': {
      const limite = limitar(entrada?.limite, 8);
      const campo = String(entrada?.ordenar_por || 'liquido');
      const desc = String(entrada?.ordem || 'maior') !== 'menor';
      const todas = await linhas();

      const chave = (l: any): number | null =>
        campo === 'unidades' ? l.unidades
        : campo === 'margem' ? l.margem
        : campo === 'margem_percentual' ? l.margemPercentual
        : campo === 'conversao' ? l.conversao30
        : l.liquido;

      // Quem nao tem o numero fica FORA do ranking, em vez de virar zero e aparecer como o pior de
      // todos: "sem custo cadastrado" nao e "margem zero".
      const validas = todas.filter((l) => chave(l) != null);
      validas.sort((a, b) => (desc ? (chave(b)! - chave(a)!) : (chave(a)! - chave(b)!)));

      return {
        criterio: `${campo}, do ${desc ? 'maior' : 'menor'} pro ${desc ? 'menor' : 'maior'}`,
        anunciosConsiderados: validas.length,
        anunciosForaDoRanking: todas.length - validas.length,
        observacao: campo.startsWith('margem')
          ? 'So entram anuncios com custo cadastrado no Tiny. Use lacunas_de_custo pra ver quem ficou de fora.'
          : undefined,
        itens: validas.slice(0, limite),
      };
    }

    case 'detalhe_do_anuncio': {
      const busca = String(entrada?.busca || '').trim().toUpperCase();
      if (!busca) return { erro: 'Informe MLB, SKU ou parte do titulo.' };
      const todas = await linhas();

      const achados = todas.filter(
        (l) =>
          l.itemId.toUpperCase() === busca ||
          (l.sku || '').toUpperCase() === busca ||
          l.titulo.toUpperCase().includes(busca) ||
          (l.sku || '').toUpperCase().includes(busca),
      );
      if (achados.length === 0) return { encontrado: false, mensagem: `Nada corresponde a "${entrada?.busca}".` };
      if (achados.length > 1 && achados.length <= 8) {
        return { varios: true, mensagem: 'Mais de um anuncio corresponde. Peca o codigo MLB exato.', opcoes: achados.map((a) => ({ itemId: a.itemId, titulo: a.titulo, liquido: a.liquido })) };
      }

      const a = achados[0];
      const nota = getListingRatings()?.items.find((r) => r.itemId === a.itemId);
      const bb = getCatalogCompetition()?.items.find((c) => c.itemId === a.itemId);
      const rep = calcularReposicao()?.items.find((r) => r.itemId === a.itemId);

      return {
        ...a,
        nota: nota ? { nota: nota.nota, avaliacoes: nota.totalAvaliacoes, recriarZera: nota.classificacao, porque: nota.evidencia } : null,
        buyBox: bb ? { situacao: bb.situacao, precoAtual: bb.precoAtual, precoParaGanhar: bb.precoParaGanhar, vencedor: bb.vencedorNickname } : null,
        reposicao: rep ? { estoque: rep.estoque, ...rep.sugestao } : null,
      };
    }

    case 'reposicao_de_estoque': {
      const r = calcularReposicao();
      if (!r) return { disponivel: false, mensagem: 'A varredura de conversao ainda nao rodou.' };
      const limite = limitar(entrada?.limite, 10);
      const urg = entrada?.urgencia ? String(entrada.urgencia) : null;
      const itens = r.items.filter((i) => (urg ? i.sugestao.urgencia === urg : i.sugestao.comprar > 0));
      return {
        resumo: r.resumo,
        parametros: r.parametros,
        investimentoEstimado: r.investimentoEstimado,
        totalNoFiltro: itens.length,
        itens: itens.slice(0, limite).map((i) => ({
          itemId: i.itemId, titulo: i.title, estoque: i.estoque,
          comprar: i.sugestao.comprar, diasAteRuptura: i.sugestao.diasAteRuptura,
          urgencia: i.sugestao.urgencia, porque: i.sugestao.explicacao,
          velocidadeIncerta: i.velocidadeAproximada,
        })),
      };
    }

    case 'notas_dos_anuncios': {
      const r = getListingRatings();
      if (!r) return { disponivel: false, mensagem: 'A varredura de notas ainda nao rodou.' };
      const limite = limitar(entrada?.limite, 10);
      const baixas = r.items
        .filter((i) => i.nota != null)
        .sort((a, b) => (a.nota ?? 5) - (b.nota ?? 5))
        .slice(0, limite);
      return {
        itens: baixas.map((i) => ({
          itemId: i.itemId, titulo: i.title, nota: i.nota, avaliacoes: i.totalAvaliacoes,
          recriarZera: i.classificacao, porque: i.evidencia,
        })),
        legenda: 'recriarZera: "recriavel" = criar outro anuncio zera a nota; "preso_ao_catalogo" = as opinioes ficam no produto do catalogo e recriar NAO zera.',
      };
    }

    case 'buy_box': {
      const r = getCatalogCompetition();
      if (!r) return { disponivel: false, mensagem: 'A varredura de catalogo ainda nao rodou.' };
      const limite = limitar(entrada?.limite, 10);
      const itens = entrada?.apenas_perdendo === false ? r.items : r.items.filter((i) => i.situacao !== 'ganhando');
      return {
        totalNoFiltro: itens.length,
        itens: itens.slice(0, limite).map((i) => ({
          itemId: i.itemId, titulo: i.title, situacao: i.situacao,
          precoAtual: i.precoAtual, precoParaGanhar: i.precoParaGanhar,
          diferenca: i.gap, vencedor: i.vencedorNickname, motivos: i.motivosPerdendo,
        })),
      };
    }

    case 'lacunas_de_custo': {
      const m = getMargem() ?? (await refreshMargem());
      const limite = limitar(entrada?.limite, 10);
      const semMargem = m.anuncios.filter((a) => a.estado !== 'com_custo');
      return {
        resumo: m.resumo,
        legendaDosEstados: ACAO_POR_ESTADO,
        totalSemMargem: semMargem.length,
        itens: semMargem.slice(0, limite).map((a) => ({
          itemId: a.itemId, titulo: a.titulo, sku: a.sku, estado: a.estado,
          liquidoPreso: a.liquido, acao: ACAO_POR_ESTADO[a.estado],
        })),
      };
    }

    case 'diagnostico_de_custos': {
      const d = await obterDiagnostico();
      const limite = limitar(entrada?.limite, 15, 30);
      return {
        ...d,
        top: d.top.slice(0, limite),
        divergenciasTiny: d.divergenciasTiny.slice(0, limite),
        kitsSemCusto: d.kitsSemCusto.slice(0, limite),
        importacao: { ...d.importacao, divergentes: d.importacao.divergentes.slice(0, limite), semCustoNoTinyComNota: d.importacao.semCustoNoTinyComNota.slice(0, limite) },
      };
    }

    case 'planejamento_de_compras': {
      const r = obterPlano(parametrosDaQuery(entrada ?? {}));
      if (!r.pronto) return { disponivel: false, mensagem: r.mensagem };
      const limite = limitar(entrada?.limite, 20, 60);
      const filtro = typeof entrada?.situacao === 'string' ? entrada.situacao : null;
      const linhas = r.plano.linhas.filter((l) => !filtro || l.situacao === filtro).slice(0, limite);
      return { ...r.plano, linhas, totalDeLinhas: r.plano.linhas.length };
    }

    case 'historico_do_anuncio': {
      const itemId = String(entrada?.itemId || '');
      const dias = limitar(entrada?.dias, 30, 400);
      const serie = serieDoAnuncio(itemId, dias);
      if (serie.length < 2) {
        return { disponivel: false, mensagem: `So ha ${serie.length} dia(s) de historico para ${itemId}. A serie diaria comeca a acumular a partir da instalacao.` };
      }
      const porDia = vendasPorDia(serie);
      const meio = Math.floor(porDia.length / 2);
      const soma = (l: typeof porDia, campo: 'unidades' | 'liquido') => l.reduce((t, d) => t + d[campo], 0);
      return {
        itemId,
        diasComRegistro: serie.length,
        porDia,
        tendencia: porDia.length >= 4
          ? {
              unidades: variacao(soma(porDia.slice(meio), 'unidades'), soma(porDia.slice(0, meio), 'unidades')),
              liquido: variacao(soma(porDia.slice(meio), 'liquido'), soma(porDia.slice(0, meio), 'liquido')),
            }
          : null,
      };
    }

    case 'promocoes_do_ml':
      return filtrarPromocoes(entrada ?? {});

    case 'promocoes_vencendo':
      return promocoesVencendo(entrada ?? {});

    case 'mercado_mais_vendidos':
      return consultaMaisVendidos(entrada ?? {});

    case 'mercado_tendencias':
      return consultaTendencias(entrada ?? {});

    case 'mercado_concorrencia':
      return consultaConcorrencia(entrada ?? {});

    case 'mercado_busca':
      return consultaBusca(entrada ?? {});

    case 'mercado_radar':
      return consultaRadar();

    case 'radar_produtos': {
      const r = consultarRadarDeProdutos({ tema: entrada?.tema ? String(entrada.tema) : undefined, limite: limitar(entrada?.limite, 15, 40) });
      return { ...r, andamento: undefined, ideias: r.ideias.map((i) => ({ ...i, imagem: undefined })) };
    }

    case 'pesquisar_produto':
      return pesquisarProduto(entrada?.termo, limitar(entrada?.limite, 8, 20));

    case 'operacao_geral': {
      const r = consultarOperacao(limitar(entrada?.dias, 7, 90));
      return {
        periodo: r.periodo, periodoAnterior: r.periodoAnterior, atual: r.atual, anterior: r.anterior,
        saude: r.saude, motivosDeAtencao: r.resumoAtencao, avisos: r.avisos,
        observacao: 'lucro = faturamento − comissao − frete − custo, apenas nos anuncios com custo; coberturaDoCusto diz quanto do faturamento isso cobre.',
      };
    }

    case 'anuncios_precisando_atencao': {
      const r = consultarOperacao(limitar(entrada?.dias, 7, 90));
      const motivo = entrada?.motivo ? String(entrada.motivo) : null;
      const lista = motivo ? r.atencao.filter((l) => l.motivos.some((m) => m.codigo === motivo)) : r.atencao;
      return {
        periodo: r.periodo, total: lista.length, porMotivo: r.resumoAtencao,
        anuncios: lista.slice(0, limitar(entrada?.limite, 10, 30)).map((l) => ({
          itemId: l.itemId, titulo: l.titulo, sku: l.sku, gravidade: l.gravidade,
          motivos: l.motivos.map((m) => `${m.texto} → ${m.acao}`),
          unidades: l.unidades, unidadesAnt: l.unidadesAnt, visitas: l.visitas, visitasAnt: l.visitasAnt,
          estoque: l.estoque, voceRecebe: l.voceRecebe, custo: l.custo,
        })),
      };
    }

    case 'esquema_do_banco':
      return {
        esquema: descreverEsquema(),
        dica: 'vendas.data e texto YYYY-MM-DD: da pra comparar com >= e <= direto, e agrupar por substr(data,1,7) pra mes.',
      };

    case 'consultar_sql': {
      const sql = String(entrada?.sql || '');
      // Teto menor que o da API: o resultado vai pro contexto do modelo, e centenas de linhas
      // gastariam a resposta inteira antes de ele chegar a conclusao.
      const limite = limitar(entrada?.limite, 50, 200);
      try {
        return consultar(sql, limite);
      } catch (err: any) {
        // O erro volta como dado pro modelo poder corrigir o SQL e tentar de novo.
        return { erro: err?.message || String(err), sqlRecebido: sql };
      }
    }

    default:
      return { erro: `Ferramenta desconhecida: ${nome}` };
  }
}
