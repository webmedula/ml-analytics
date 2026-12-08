import { config } from '../config';
import { logger } from '../logger';
import { listarProdutos, type ProdutoNormalizado } from '../tiny/tinyClient';
import { chaveSku } from './custos';
import type { EstadoDeCusto, LacunaDoAnuncio } from './margem';
import { obterMotivos, obterNaoRelacionados, statusVinculos, type StatusVinculos } from './vinculosTiny';
import { getMargem, quandoMargemMudar, reaplicarCustosManuais, refreshMargem, type ResultadoMargem } from './margemScan';
import { buscarDetalhes, type DetalheDoAnuncio } from './anunciosDetalhe';
import { listarManuais, type CustoManual, type CustosManuais } from './custosManuais';
import { vendasPorPrecoPago, type VendaPorPrecoPago } from '../db/banco';

/** v102/v103: vendas por preco pago de cada anuncio, do banco; sem banco, sem a coluna. */
function lerPromocoes(dias: number): Map<string, VendaPorPrecoPago[]> | undefined {
  try {
    const m = new Map<string, VendaPorPrecoPago[]>();
    for (const v of vendasPorPrecoPago(dias || 30)) { const l = m.get(v.itemId) ?? []; l.push(v); m.set(v.itemId, l); }
    return m;
  } catch (err: any) {
    logger.warn('[CUSTOS] Promocoes por anuncio indisponiveis:', err?.message || err);
    return undefined;
  }
}

/**
 * DIAGNOSTICO DE CUSTOS (v50) — etapa 1 da analise de custos da MCS.
 *
 * Responde, sem mudar nada em lugar nenhum, o quanto da margem de hoje da pra confiar:
 *  - quanto do faturamento tem custo cadastrado no Tiny;
 *  - onde o preco de custo e o custo medio do Tiny discordam (sinal de numero velho ou digitado errado);
 *  - kits sem custo;
 *  - o imposto que saiu DE FATO nas vendas, por produto (lido das notas guardadas no backup);
 *  - o custo do Tiny ao lado do custo da ultima nota de importacao;
 *  - os 50 anuncios que mais faturam (v54: por anuncio), com custo, imposto, margem e o "Voce recebe" do ML.
 *
 * A MCS revende produtos importados pela propria empresa; o custo digitado no Tiny ja inclui frete,
 * impostos de importacao e despacho. Por isso a nota de importacao serve de CONFERENCIA, nao de fonte.
 */

// ---------- formato que vem do backup (/painel/api/impostos) ----------

export interface ImpostoSkuBackup {
  sku: string;
  descricao: string;
  quantidade: number;
  valorDaVenda: number;
  impostos: number;
  percentual: number | null;
  percentualTotTrib: number | null;
}

export interface ImportacaoSkuBackup {
  sku: string;
  descricao: string;
  quantidade: number;
  custoTotal: number;
  custoPorUnidade: number | null;
  ultimaEntrada: string;
}

export interface RespostaImpostosBackup {
  de: string;
  ate: string;
  meses: string[];
  notasLidas: number;
  regime: { crt: string | null; nome: string; observacao: string | null };
  vendas: { total: { valorDaVenda: number; impostos: number; percentual: number | null; percentualTotTrib: number | null }; porSku: ImpostoSkuBackup[] };
  importacoes: { porSku: ImportacaoSkuBackup[]; observacao: string };
}

export type ImpostosDoBackup =
  | { disponivel: true; dados: RespostaImpostosBackup }
  | { disponivel: false; calculando: boolean; motivo: string };

// ---------- resultado ----------

/** v54: uma linha por ANUNCIO (antes era por SKU, e varios anuncios do mesmo produto ficavam misturados). */
export interface LinhaTop {
  itemId: string;
  sku: string | null;
  /** v66: SKU escrito no anuncio do ML, quando difere do produto vinculado no Tiny */
  skuDoMl?: string | null;
  /** v66: true quando o produto (e o custo) veio do vinculo do anuncio no Tiny */
  vinculadoNoTiny?: boolean;
  titulo: string;
  /** quantos anuncios vendem o mesmo SKU na janela (1 = so este) */
  anunciosDoSku: number;
  unidades: number;
  bruto: number;
  /** bruto - comissao - frete (o mesmo liquido da aba Desempenho). */
  liquido: number;
  estado: EstadoDeCusto;
  custoUnitario: number | null;
  /** 'manual' = digitado no painel (vale mais que o Tiny) */
  custoOrigem: 'tiny' | 'manual' | null;
  custoMercadoria: number | null;
  /** % de imposto usado: o do produto quando ha venda suficiente nas notas; senao o geral. */
  impostoPct: number | null;
  impostoOrigem: 'produto' | 'geral' | null;
  impostoEstimado: number | null;
  /** liquido - mercadoria (antes do imposto). Sem custo fica null. */
  margemAntesDoImposto: number | null;
  /** liquido - mercadoria - imposto. Sem custo (ou sem imposto conhecido) fica null: "nao sei", nunca zero. */
  margem: number | null;
  margemPct: number | null;
  custoNotaImportacao: number | null;
  diferencaImportacaoPct: number | null;
  /**
   * v55: quanto sobra em CADA venda. Com os dados do ML: "voce recebe" de hoje − custo − imposto sobre o preco
   * de hoje (base 'hoje'). Sem eles: media dos 30 dias, liquido ÷ unidades − custo − imposto (base 'media30').
   * Sem imposto conhecido sai antes do imposto (comImposto false). Sem custo: null.
   */
  margemUnitaria: number | null;
  /** margem unitaria ÷ preco de venda, em % */
  margemUnitariaPct: number | null;
  margemUnitariaBase: 'hoje' | 'media30' | null;
  margemUnitariaComImposto: boolean;
  /** dados da linha do anuncio na Gestao de anuncios do ML ("Voce recebe" etc.); null se nao lidos */
  ml: DetalheDoAnuncio | null;
  /**
   * v102: quanto o anuncio deixou de cobrar em promocoes na janela (preco cheio − preco pago, vezes as unidades).
   * Ja esta dentro do bruto/liquido (nao e descontado de novo). null = sem dado do preco cheio nas vendas.
   */
  promocao?: ResumoPromocao | null;
}

export interface ResumoPromocao {
  desconto: number;
  unidadesEmPromocao: number;
  unidades: number;
  /** desconto ÷ (bruto + desconto): quanto do preco cheio ficou na promocao */
  pctDoCheio: number | null;
  /** v103: true quando parte das vendas nao trouxe o preco cheio e foi usado o preco cheio de hoje do anuncio */
  estimado: boolean;
}

/**
 * v103: desconto de promocoes do anuncio, venda a venda (preco cheio − preco pago, vezes as unidades). Quando o ML
 * nao mandou o preco cheio da venda, usa o preco cheio de hoje do anuncio (`precoCheioHoje`) e marca estimado.
 * Sem nenhuma referencia de preco cheio: null. PURA.
 */
export function resumirPromocao(vendas: Array<{ preco: number; precoCheio: number | null; unidades: number }> | undefined, precoCheioHoje: number | null): ResumoPromocao | null {
  if (!vendas?.length) return null;
  let desconto = 0, emPromo = 0, unidades = 0, cheio = 0, estimado = false, semRef = 0;
  for (const v of vendas) {
    unidades += v.unidades;
    let c = v.precoCheio;
    if (c == null && precoCheioHoje != null) { c = precoCheioHoje; estimado = true; }
    if (c == null) { semRef += v.unidades; cheio += v.preco * v.unidades; continue; }
    const ref = Math.max(c, v.preco);
    cheio += ref * v.unidades;
    if (ref - v.preco > 0.009) { desconto += (ref - v.preco) * v.unidades; emPromo += v.unidades; }
  }
  if (semRef === unidades) return null;
  return { desconto: r2(desconto), unidadesEmPromocao: emPromo, unidades, pctDoCheio: cheio > 0 ? r1((desconto / cheio) * 100) : null, estimado };
}

/** v90: anuncio que vendeu e nao tem produto ligado no Tiny (ou cujo vinculo o sistema ainda nao conhece). */
export interface SemVinculo {
  itemId: string;
  titulo: string;
  skuDoMl: string | null;
  motivo: 'nao_relacionado' | 'desconhecido';
  /** v91: por que o vinculo nao foi achado nos pedidos */
  detalhe?: string | null;
  custo: number | null;
  custoOrigem: 'tiny' | 'manual' | null;
  liquido: number;
  unidades: number;
}

export interface DiagnosticoCustos {
  atualizadoEm: string;
  /** v66: produto vinculado a cada anuncio no Tiny (descoberto pelos pedidos) */
  vinculos?: StatusVinculos & { usados: number; semVinculo: SemVinculo[] };
  janelaDias: number;
  cobertura: {
    anuncios: number;
    porEstado: Record<EstadoDeCusto, number>;
    liquidoPorEstado: Record<EstadoDeCusto, number>;
    coberturaPorAnuncio: number;
    coberturaPorFaturamento: number;
  };
  tiny: { produtosLidos: number; comPrecoCusto: number; comCustoMedio: number; semCusto: number; kits: number };
  divergenciasTiny: Array<{ sku: string; descricao: string; custoPreco: number; custoMedio: number; diferencaPct: number; liquido: number }>;
  kitsSemCusto: Array<{ sku: string; descricao: string; liquido: number }>;
  impostos: {
    disponivel: boolean;
    calculando: boolean;
    motivo: string | null;
    periodo: string | null;
    notasLidas: number | null;
    regime: string | null;
    observacao: string | null;
    percentualGeral: number | null;
    percentualTotTribGeral: number | null;
    produtosComImposto: number;
  };
  importacao: {
    disponivel: boolean;
    conferidos: number;
    divergentes: Array<{ sku: string; descricao: string; custoTiny: number; custoNota: number; diferencaPct: number; ultimaEntrada: string; liquido: number }>;
    semCustoNoTinyComNota: Array<{ sku: string; descricao: string; custoNota: number; ultimaEntrada: string }>;
    observacao: string | null;
  };
  top: LinhaTop[];
  /** v54: custos digitados no painel */
  manuais: CustoManual[];
  /** Frases curtas com o que o diagnostico achou, na ordem em que vale agir. */
  achados: string[];
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r1 = (n: number): number => Math.round(n * 10) / 10;
const brl = (n: number): string => 'R$ ' + r2(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Diferenca de b em relacao a a, em %. */
const difPct = (a: number, b: number): number => r1(((b - a) / a) * 100);
const pct = (n: number): string => `${String(n).replace('.', ',')}%`;
/** Anuncios na tabela dos que mais faturam. */
const TOP_N = 50;

/** Faturamento minimo do produto nas notas pra usar o % de imposto dele em vez do geral. */
const MIN_VENDA_PARA_PCT_PROPRIO = 300;

export interface TabelaDeImpostos {
  simples: boolean;
  pctGeral: number | null;
  porSku: Map<string, ImpostoSkuBackup>;
  /** % de imposto da venda de um SKU (chave normalizada): o do produto com venda suficiente, senao o geral. */
  pctDoSku: (sku: string) => { pct: number | null; origem: 'produto' | 'geral' | null };
}

/**
 * v51: a regra do % de imposto num lugar so (diagnostico, ficha de lucro, promocoes e Central usam a mesma).
 * No Simples o imposto nao vem item a item na nota: devolve null em vez de inventar.
 */
export function tabelaDeImpostos(dados: RespostaImpostosBackup | null): TabelaDeImpostos {
  const simples = !!dados?.regime.observacao;
  const porSku = new Map<string, ImpostoSkuBackup>();
  if (dados) for (const v of dados.vendas.porSku) { const k = chaveSku(v.sku); if (k) porSku.set(k, v); }
  const pctGeral = dados && !simples ? dados.vendas.total.percentual : null;
  const pctDoSku = (k: string): { pct: number | null; origem: 'produto' | 'geral' | null } => {
    if (!dados || simples) return { pct: null, origem: null };
    const v = porSku.get(k);
    if (v && v.valorDaVenda >= MIN_VENDA_PARA_PCT_PROPRIO && v.percentual != null) return { pct: v.percentual, origem: 'produto' };
    return pctGeral != null ? { pct: pctGeral, origem: 'geral' } : { pct: null, origem: null };
  };
  return { simples, pctGeral, porSku, pctDoSku };
}

/** v55: margem de UMA venda do anuncio (ver LinhaTop.margemUnitaria). PURA. */
export function margemPorUnidade(
  custo: number | null,
  impostoPct: number | null,
  ml: Pick<DetalheDoAnuncio, 'voceRecebe' | 'preco' | 'precoPromocao'> | null,
  liquido: number,
  bruto: number,
  unidades: number,
): Pick<LinhaTop, 'margemUnitaria' | 'margemUnitariaPct' | 'margemUnitariaBase' | 'margemUnitariaComImposto'> {
  const precoHoje = ml ? ml.precoPromocao ?? ml.preco : null;
  let base: 'hoje' | 'media30' | null = null, recebe: number | null = null, preco: number | null = null;
  if (ml?.voceRecebe != null && precoHoje != null) { base = 'hoje'; recebe = ml.voceRecebe; preco = precoHoje; }
  else if (unidades > 0) { base = 'media30'; recebe = liquido / unidades; preco = bruto / unidades; }
  if (custo == null || recebe == null || preco == null) return { margemUnitaria: null, margemUnitariaPct: null, margemUnitariaBase: base, margemUnitariaComImposto: impostoPct != null };
  const imposto = impostoPct != null ? (preco * impostoPct) / 100 : 0;
  const m = r2(recebe - custo - imposto);
  return { margemUnitaria: m, margemUnitariaPct: preco > 0 ? r1((m / preco) * 100) : null, margemUnitariaBase: base, margemUnitariaComImposto: impostoPct != null };
}

/**
 * Monta o diagnostico. Funcao pura: recebe margem (ML + Tiny), catalogo do Tiny e impostos do backup.
 */
export function montarDiagnostico(
  margem: Pick<ResultadoMargem, 'janelaDias' | 'resumo' | 'anuncios'>,
  produtos: ProdutoNormalizado[],
  impostos: ImpostosDoBackup,
  opcoes: { divergenciaPct: number; topN?: number; agora?: Date; detalhes?: Map<string, DetalheDoAnuncio>; manuais?: CustosManuais; promocoes?: Map<string, VendaPorPrecoPago[]> },
): DiagnosticoCustos {
  const lim = opcoes.divergenciaPct;
  const topN = opcoes.topN ?? TOP_N;

  // --- faturamento por SKU (varios anuncios podem vender o mesmo produto) ---
  interface PorSku { sku: string; titulo: string; anuncios: number; unidades: number; bruto: number; liquido: number; estado: EstadoDeCusto; custo: number | null }
  const porSku = new Map<string, PorSku>();
  const semSku: LacunaDoAnuncio[] = [];
  for (const a of margem.anuncios) {
    const k = chaveSku(a.sku);
    if (!k) { semSku.push(a); continue; }
    const s = porSku.get(k) ?? { sku: k, titulo: a.titulo, anuncios: 0, unidades: 0, bruto: 0, liquido: 0, estado: a.estado, custo: a.custo };
    s.anuncios++;
    s.unidades += a.unidades || 0;
    s.bruto += a.bruto || 0;
    s.liquido += a.liquido || 0;
    if (!s.titulo && a.titulo) s.titulo = a.titulo;
    porSku.set(k, s);
  }
  const liquidoDoSku = (sku: string) => r2(porSku.get(sku)?.liquido ?? 0);

  // --- catalogo do Tiny ---
  const tiny = new Map<string, ProdutoNormalizado>();
  for (const p of produtos) { const k = chaveSku(p.sku); if (k && !tiny.has(k)) tiny.set(k, p); }
  let comPrecoCusto = 0, comCustoMedio = 0, semCusto = 0, kits = 0;
  const divergenciasTiny: DiagnosticoCustos['divergenciasTiny'] = [];
  const kitsSemCusto: DiagnosticoCustos['kitsSemCusto'] = [];
  for (const [k, p] of tiny) {
    if (p.custoPreco) comPrecoCusto++;
    if (p.custoMedio) comCustoMedio++;
    if (!p.custo) semCusto++;
    if (p.tipo === 'K') {
      kits++;
      if (!p.custo) kitsSemCusto.push({ sku: k, descricao: p.descricao || '', liquido: liquidoDoSku(k) });
    }
    if (p.custoPreco && p.custoMedio) {
      const d = difPct(p.custoPreco, p.custoMedio);
      if (Math.abs(d) >= lim) divergenciasTiny.push({ sku: k, descricao: p.descricao || '', custoPreco: p.custoPreco, custoMedio: p.custoMedio, diferencaPct: d, liquido: liquidoDoSku(k) });
    }
  }
  divergenciasTiny.sort((a, b) => b.liquido - a.liquido || Math.abs(b.diferencaPct) - Math.abs(a.diferencaPct));
  kitsSemCusto.sort((a, b) => b.liquido - a.liquido);

  // --- impostos e importacao (backup) ---
  const dados = impostos.disponivel ? impostos.dados : null;
  const tabela = tabelaDeImpostos(dados);
  const { simples, pctGeral, pctDoSku } = tabela;
  const impostoSku = tabela.porSku;
  const importSku = new Map<string, ImportacaoSkuBackup>();
  if (dados) for (const v of dados.importacoes.porSku) { const k = chaveSku(v.sku); if (k) importSku.set(k, v); }

  let conferidos = 0;
  const divergentes: DiagnosticoCustos['importacao']['divergentes'] = [];
  const semCustoNoTinyComNota: DiagnosticoCustos['importacao']['semCustoNoTinyComNota'] = [];
  for (const [k, imp] of importSku) {
    if (imp.custoPorUnidade == null || !(imp.custoPorUnidade > 0)) continue;
    const custoTiny = tiny.get(k)?.custo ?? null;
    if (custoTiny == null) {
      semCustoNoTinyComNota.push({ sku: k, descricao: imp.descricao, custoNota: r2(imp.custoPorUnidade), ultimaEntrada: imp.ultimaEntrada });
      continue;
    }
    conferidos++;
    const d = difPct(custoTiny, imp.custoPorUnidade);
    if (Math.abs(d) >= lim) divergentes.push({ sku: k, descricao: imp.descricao, custoTiny, custoNota: r2(imp.custoPorUnidade), diferencaPct: d, ultimaEntrada: imp.ultimaEntrada, liquido: liquidoDoSku(k) });
  }
  divergentes.sort((a, b) => b.liquido - a.liquido || Math.abs(b.diferencaPct) - Math.abs(a.diferencaPct));

  // --- top N anuncios por faturamento liquido (v54: por anuncio, com o SKU junto) ---
  const top: LinhaTop[] = [...margem.anuncios]
    .filter((a) => (a.liquido || 0) > 0 || (a.unidades || 0) > 0)
    .sort((a, b) => (b.liquido || 0) - (a.liquido || 0))
    .slice(0, topN)
    .map((a) => {
      const k = chaveSku(a.sku);
      const bruto = a.bruto || 0, liquido = a.liquido || 0, unidades = a.unidades || 0;
      const custo = a.custo ?? null;
      const custoMercadoria = custo != null ? r2(custo * unidades) : null;
      const { pct, origem } = k ? pctDoSku(k) : pctGeral != null ? { pct: pctGeral, origem: 'geral' as const } : { pct: null, origem: null };
      const impostoEstimado = pct != null ? r2((bruto * pct) / 100) : null;
      const antes = custoMercadoria != null ? r2(liquido - custoMercadoria) : null;
      const margemV = antes != null && impostoEstimado != null ? r2(antes - impostoEstimado) : null;
      const imp = k ? importSku.get(k) : undefined;
      const custoNota = imp?.custoPorUnidade != null ? r2(imp.custoPorUnidade) : null;
      const ml = opcoes.detalhes?.get(a.itemId) ?? null;
      const unit = margemPorUnidade(custo, pct, ml, liquido, bruto, unidades);
      return {
        itemId: a.itemId,
        sku: k,
        skuDoMl: a.skuDoMl !== undefined && chaveSku(a.skuDoMl) !== k ? a.skuDoMl : undefined,
        vinculadoNoTiny: a.vinculadoNoTiny ?? false,
        titulo: a.titulo,
        anunciosDoSku: k ? porSku.get(k)?.anuncios ?? 1 : 1,
        unidades,
        bruto: r2(bruto),
        liquido: r2(liquido),
        estado: a.estado,
        custoUnitario: custo,
        custoOrigem: a.custoOrigem ?? (custo != null ? 'tiny' : null),
        custoMercadoria,
        impostoPct: pct,
        impostoOrigem: origem,
        impostoEstimado,
        margemAntesDoImposto: antes,
        margem: margemV,
        margemPct: margemV != null && bruto > 0 ? r1((margemV / bruto) * 100) : null,
        custoNotaImportacao: custoNota,
        diferencaImportacaoPct: custoNota != null && custo ? difPct(custo, custoNota) : null,
        ...unit,
        ml,
        promocao: opcoes.promocoes ? resumirPromocao(opcoes.promocoes.get(a.itemId), ml?.preco ?? null) : null,
      };
    });

  // --- achados, em palavras ---
  const res = margem.resumo;
  const achados: string[] = [];
  const liqTotal = Object.values(res.liquidoPorEstado).reduce((t, v) => t + v, 0);
  const semCustoLiq = liqTotal - res.liquidoPorEstado.com_custo;
  achados.push(`${pct(res.coberturaPorLiquido)} do faturamento líquido dos últimos ${margem.janelaDias} dias tem custo cadastrado no Tiny (${pct(res.cobertura)} dos anúncios).`);
  if (semCustoLiq > 0) {
    const partes: string[] = [];
    if (res.liquidoPorEstado.sem_custo_no_tiny > 0) partes.push(`${brl(res.liquidoPorEstado.sem_custo_no_tiny)} em produtos sem custo no Tiny`);
    if (res.liquidoPorEstado.fora_do_tiny > 0) partes.push(`${brl(res.liquidoPorEstado.fora_do_tiny)} em anúncios cujo SKU não existe no Tiny`);
    if (res.liquidoPorEstado.sem_sku > 0) partes.push(`${brl(res.liquidoPorEstado.sem_sku)} em anúncios sem SKU`);
    achados.push(`Faturamento sem custo: ${partes.join('; ')}.`);
  }
  const nManuais = Object.keys(opcoes.manuais ?? {}).length;
  if (nManuais) achados.push(`${nManuais} custo(s) digitado(s) aqui no painel valem no lugar do Tiny.`);
  if (divergentes.length) achados.push(`${divergentes.length} produto(s) com o custo do Tiny ${lim}% ou mais longe do custo da nota de importação. Pode ser lote novo sem atualizar o Tiny, ou despesas que a nota não tem.`);
  if (semCustoNoTinyComNota.length) achados.push(`${semCustoNoTinyComNota.length} produto(s) têm nota de importação mas estão sem custo no Tiny: o custo da nota serve de ponto de partida.`);
  if (divergenciasTiny.length) achados.push(`${divergenciasTiny.length} produto(s) com preço de custo e custo médio do Tiny diferentes em ${lim}% ou mais.`);
  if (kitsSemCusto.length) achados.push(`${kitsSemCusto.length} kit(s) sem custo no Tiny.`);
  if (!dados) achados.push(impostos.disponivel ? '' : `Imposto real ainda não disponível: ${impostos.motivo}`);
  else if (simples) achados.push(`O emitente está no ${dados.regime.nome}: o imposto da venda (DAS) não vem item a item na nota, então a margem abaixo sai sem imposto. Informe a alíquota efetiva do DAS para completar.`);
  else if (pctGeral != null) achados.push(`O imposto que saiu nas notas de venda de ${dados.de} a ${dados.ate} foi ${pct(pctGeral)} do valor vendido, em média.`);

  return {
    atualizadoEm: (opcoes.agora ?? new Date()).toISOString(),
    janelaDias: margem.janelaDias,
    cobertura: {
      anuncios: res.total,
      porEstado: res.porEstado,
      liquidoPorEstado: res.liquidoPorEstado,
      coberturaPorAnuncio: res.cobertura,
      coberturaPorFaturamento: res.coberturaPorLiquido,
    },
    tiny: { produtosLidos: tiny.size, comPrecoCusto, comCustoMedio, semCusto, kits },
    divergenciasTiny: divergenciasTiny.slice(0, 50),
    kitsSemCusto: kitsSemCusto.slice(0, 50),
    impostos: {
      disponivel: !!dados,
      calculando: !impostos.disponivel && impostos.calculando,
      motivo: impostos.disponivel ? null : impostos.motivo,
      periodo: dados ? `${dados.de} a ${dados.ate}` : null,
      notasLidas: dados?.notasLidas ?? null,
      regime: dados?.regime.nome ?? null,
      observacao: dados?.regime.observacao ?? null,
      percentualGeral: pctGeral,
      percentualTotTribGeral: dados?.vendas.total.percentualTotTrib ?? null,
      produtosComImposto: impostoSku.size,
    },
    importacao: {
      disponivel: !!dados,
      conferidos,
      divergentes: divergentes.slice(0, 50),
      semCustoNoTinyComNota: semCustoNoTinyComNota.slice(0, 50),
      observacao: dados?.importacoes.observacao ?? null,
    },
    top,
    manuais: Object.values(opcoes.manuais ?? {}).sort((a, b) => b.em.localeCompare(a.em)),
    achados: achados.filter(Boolean),
  };
}

// ---------- leitura do backup ----------

/**
 * v56: diz QUAL das duas variaveis o servico nao enxerga. A causa mais comum e a variavel salva no painel de
 * deploy sem implantar de novo: o servico so le o ambiente quando sobe. PURA.
 */
export function motivoSemConfiguracao(url: string, chave: string): string {
  const faltam = [!url ? 'BACKUP_BASE_URL' : null, !chave ? 'BACKUP_API_KEY' : null].filter(Boolean).join(' e ');
  return `o serviço que está no ar não enxerga ${faltam}. Se já estão no ambiente, implante (deploy) de novo para elas valerem; confira também o nome exato. BACKUP_API_KEY é a PANEL_API_KEY do backup.`;
}

export async function buscarImpostosDoBackup(periodo?: { de: string; ate: string }): Promise<ImpostosDoBackup> {
  if (!config.backupBaseUrl || !config.backupApiKey) return { disponivel: false, calculando: false, motivo: motivoSemConfiguracao(config.backupBaseUrl, config.backupApiKey) };
  try {
    const qs = periodo ? `?de=${encodeURIComponent(periodo.de)}&ate=${encodeURIComponent(periodo.ate)}` : '';
    const res = await fetch(`${config.backupBaseUrl}/painel/api/impostos${qs}`, {
      headers: { 'x-api-key': config.backupApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    const corpo: any = await res.json().catch(() => ({}));
    if (res.status === 202) return { disponivel: false, calculando: true, motivo: 'o backup está somando as notas fiscais; tente de novo em alguns minutos.' };
    if (res.status === 404) return { disponivel: false, calculando: false, motivo: 'o backup ainda não tem a rota de impostos (precisa da versão 0.10.0) ou está sem PANEL_API_KEY.' };
    if (res.status === 401) return { disponivel: false, calculando: false, motivo: 'o backup recusou a chave: confira se BACKUP_API_KEY é igual à PANEL_API_KEY do backup.' };
    if (!res.ok) return { disponivel: false, calculando: false, motivo: `o backup respondeu ${res.status}${corpo?.erro ? ` (${corpo.erro})` : ''}.` };
    return { disponivel: true, dados: corpo as RespostaImpostosBackup };
  } catch (err: any) {
    return { disponivel: false, calculando: false, motivo: `não consegui falar com o backup (${err?.message || err}).` };
  }
}

let impostosCache: { em: number; valor: ImpostosDoBackup } | null = null;

/** Impostos do backup com cache: 6 h quando vieram; 5 min enquanto o backup ainda soma ou falhou. */
export async function impostosComCache(forcar = false): Promise<ImpostosDoBackup> {
  const validade = impostosCache?.valor.disponivel ? 6 * 3600_000 : 5 * 60_000;
  if (!forcar && impostosCache && Date.now() - impostosCache.em < validade) return impostosCache.valor;
  const valor = await buscarImpostosDoBackup();
  impostosCache = { em: Date.now(), valor };
  return valor;
}

// ---------- cache e orquestracao ----------

let cache: DiagnosticoCustos | null = null;
/** O que entrou no ultimo diagnostico: refazer so a parte do backup nao precisa varrer ML e Tiny de novo. */
let entradas: { margem: ResultadoMargem; produtos: ProdutoNormalizado[]; detalhes: Map<string, DetalheDoAnuncio> } | null = null;

// v66: os vinculos do Tiny chegaram depois (segundo plano): remonta com a margem nova, sem ir ao ML de novo.
quandoMargemMudar(async () => {
  const m = getMargem();
  if (!entradas || !m) return;
  entradas = { ...entradas, margem: m };
  cache = montar(await impostosComCache());
});

export function getDiagnostico(): DiagnosticoCustos | null {
  return cache;
}

const idsDoTop = (m: ResultadoMargem): string[] =>
  [...m.anuncios].filter((a) => (a.liquido || 0) > 0 || (a.unidades || 0) > 0).sort((a, b) => (b.liquido || 0) - (a.liquido || 0)).slice(0, TOP_N).map((a) => a.itemId);

/** v90: anuncios com venda e sem produto ligado no Tiny, do que mais fatura para o que menos. PURA. */
export function listarSemVinculo(anuncios: ResultadoMargem['anuncios'], naoRelacionados: Record<string, unknown>, max = 100, motivos: Record<string, string> = {}): SemVinculo[] {
  return anuncios
    .filter((a) => !a.vinculadoNoTiny && ((a.liquido || 0) > 0 || (a.unidades || 0) > 0))
    .sort((a, b) => (b.liquido || 0) - (a.liquido || 0))
    .slice(0, max)
    .map((a) => ({
      itemId: a.itemId, titulo: a.titulo, skuDoMl: a.skuDoMl !== undefined ? a.skuDoMl : a.sku,
      motivo: naoRelacionados[a.itemId] ? 'nao_relacionado' as const : 'desconhecido' as const,
      // v99: motivo do anuncio ou das variacoes dele (anuncio com cores)
      detalhe: [motivos[a.itemId], ...Object.entries(motivos).filter(([k]) => k.startsWith(a.itemId + '#')).map(([k, v]) => `variação ${k.split('#')[1]}: ${v}`)].filter(Boolean).join(' | ') || null,
      custo: a.custo ?? null, custoOrigem: a.custoOrigem ?? null, liquido: r2(a.liquido || 0), unidades: a.unidades || 0,
    }));
}

function comVinculos(d: DiagnosticoCustos): DiagnosticoCustos {
  const anuncios = entradas ? entradas.margem.anuncios : [];
  const usados = anuncios.filter((a) => a.vinculadoNoTiny).length;
  return { ...d, vinculos: { ...statusVinculos(), usados, semVinculo: listarSemVinculo(anuncios, obterNaoRelacionados(), 100, obterMotivos()) } };
}

function montar(impostos: ImpostosDoBackup): DiagnosticoCustos {
  return comVinculos(montarDiagnostico(entradas!.margem, entradas!.produtos, impostos, { divergenciaPct: config.custoDivergenciaPct, detalhes: entradas!.detalhes, manuais: listarManuais(), promocoes: lerPromocoes(entradas!.margem.janelaDias) }));
}

/** Refaz o diagnostico: margem (cache de ate 6 h, senao varre), catalogo do Tiny, impostos do backup e os dados dos anuncios no ML. */
export async function refreshDiagnostico(): Promise<DiagnosticoCustos> {
  const atual = getMargem();
  const idadeH = atual ? (Date.now() - new Date(atual.atualizadoEm).getTime()) / 3_600_000 : Infinity;
  const margem = atual && idadeH < 6 ? atual : await refreshMargem();
  const vendas7 = new Map(margem.anuncios.map((a) => [a.itemId, a.unidadesD7 ?? 0]));
  const [produtos, impostos, detalhes] = await Promise.all([listarProdutos(5000), impostosComCache(true), buscarDetalhes(idsDoTop(margem), vendas7)]);
  // v92: os vinculos do Tiny podem ter chegado enquanto o catalogo era lido; usa a margem mais nova.
  entradas = { margem: getMargem() ?? margem, produtos, detalhes };
  cache = montar(impostos);
  logger.info(`[CUSTOS] diagnostico: ${cache.cobertura.coberturaPorFaturamento}% do faturamento com custo; impostos ${cache.impostos.disponivel ? 'ok' : 'indisponivel'}.`);
  return cache;
}

/**
 * Serve o diagnostico. Sem cache, monta. Se o backup ainda estava somando as notas, pergunta de novo so a ele
 * (barato) e remonta com o que ja tinha de ML e Tiny.
 */
export async function obterDiagnostico(forcar = false): Promise<DiagnosticoCustos> {
  if (forcar || !cache || !entradas) return refreshDiagnostico();
  // v92: a margem mudou depois do ultimo diagnostico (ex.: vinculos do Tiny chegaram): remonta sem ir ao ML de novo.
  const atual = getMargem();
  if (atual && atual !== entradas.margem) {
    entradas = { ...entradas, margem: atual };
    cache = montar(await impostosComCache());
  }
  // v56: sem imposto (backup somando, fora do ar ou recusando), pergunta de novo ao backup. Barato: o
  // resultado de falha fica 5 min em cache.
  if (!cache.impostos.disponivel) cache = montar(await impostosComCache(cache.impostos.calculando));
  return comVinculos(cache);
}

/** v54: depois de mudar um custo manual, remonta com o que ja tinha (sem ir ao ML nem ao Tiny). */
export async function remontarComCustosManuais(): Promise<DiagnosticoCustos | null> {
  const m = reaplicarCustosManuais();
  if (!entradas || !m) return null;
  entradas = { ...entradas, margem: m };
  cache = montar(await impostosComCache());
  return cache;
}
