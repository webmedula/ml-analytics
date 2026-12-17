import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { config } from '../config';
import { logger } from '../logger';
import type { FotoPromocao, ProgramadaFoto, PropostaFoto } from '../core/promocoesAcompanhamento';

/**
 * BANCO LOCAL (SQLite) — onde tudo fica guardado de verdade.
 *
 * Ate aqui o sistema so tinha caches: retratos do momento, sobrescritos a cada varredura, presos a
 * janela de 30 dias que a API do ML aceita consultar. Isso responde "como estou agora" e nunca
 * "como estava em maio".
 *
 * Com a linha de pedido gravada por (pedido, item), cada varredura ACUMULA em vez de substituir. Em
 * alguns meses existe base pra comparar periodos, medir efeito de promocao e ver sazonalidade —
 * coisas que hoje sao impossiveis, nao por falta de codigo, mas por falta de dado guardado.
 *
 * SQLite nativo do Node: sem dependencia com compilacao nativa, que na imagem alpine seria uma
 * fonte permanente de problema de build.
 */

let db: DatabaseSync | null = null;

/**
 * Carrega o SQLite na HORA DE USAR, e nao no topo do arquivo.
 *
 * `node:sqlite` nao aparece em `module.builtinModules` enquanto e experimental, e por isso o
 * empacotador do vitest tenta resolver como se fosse um pacote no disco — derrubando todo teste que
 * apenas importa este modulo, mesmo sem tocar no banco. Carregar aqui dentro resolve isso e ainda
 * transforma a ausencia numa mensagem util em vez de um erro de resolucao no boot.
 */
function carregarSqlite(): typeof import('node:sqlite') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('node:sqlite');
  } catch (err: any) {
    throw new Error(
      'Este servico precisa do SQLite nativo do Node (node:sqlite), disponivel a partir do Node 22. ' +
      `Versao em uso: ${process.version}. Atualize a imagem base. Detalhe: ${err?.message || err}`,
    );
  }
}

export function caminhoDoBanco(): string {
  return path.join(config.dataDir, 'analytics.db');
}

/** Cria as tabelas se faltarem. Roda a cada abertura: barato, e deixa o esquema versionado no codigo. */
function migrar(banco: DatabaseSync): void {
  banco.exec(`
    PRAGMA journal_mode = WAL;

    -- Uma linha por (pedido, anuncio). E o registro que nunca deve ser perdido: a partir dele
    -- qualquer agregacao pode ser recalculada.
    CREATE TABLE IF NOT EXISTS vendas (
      order_id       TEXT NOT NULL,
      item_id        TEXT NOT NULL,
      data_criacao   TEXT,
      data           TEXT,              -- YYYY-MM-DD, pra agrupar sem funcao de data
      status         TEXT,
      sku            TEXT,
      titulo         TEXT,
      quantidade     INTEGER,
      preco_unitario REAL,
      sale_fee       REAL,              -- comissao POR UNIDADE, como o ML informa
      bruto          REAL,              -- preco_unitario * quantidade
      comissao       REAL,              -- sale_fee * quantidade
      shipment_id    TEXT,
      frete          REAL,              -- rateado; preenchido quando o envio e resolvido
      registrado_em  TEXT,
      PRIMARY KEY (order_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_vendas_data ON vendas(data);
    CREATE INDEX IF NOT EXISTS idx_vendas_item ON vendas(item_id);
    CREATE INDEX IF NOT EXISTS idx_vendas_sku  ON vendas(sku);

    -- Retrato atual de cada anuncio. Sobrescrito a cada varredura (o historico de vendas mora em vendas).
    CREATE TABLE IF NOT EXISTS anuncios (
      item_id            TEXT PRIMARY KEY,
      titulo             TEXT,
      sku                TEXT,
      origem_do_sku      TEXT,
      permalink          TEXT,
      status             TEXT,
      catalogo           INTEGER,
      catalog_product_id TEXT,
      preco              REAL,
      estoque            INTEGER,
      visitas_30         INTEGER,
      visitas_7          INTEGER,
      nota               REAL,
      avaliacoes         INTEGER,
      classificacao_nota TEXT,
      custo              REAL,
      estado_do_custo    TEXT,
      atualizado_em      TEXT
    );

    -- Custo por SKU, vindo do Tiny.
    CREATE TABLE IF NOT EXISTS custos (
      sku           TEXT PRIMARY KEY,
      custo         REAL,
      atualizado_em TEXT
    );

    -- Uma linha por anuncio por dia: estoque e preco mudam e ninguem guarda o passado deles.
    CREATE TABLE IF NOT EXISTS snapshots_diarios (
      data          TEXT NOT NULL,
      item_id       TEXT NOT NULL,
      preco         REAL,
      estoque       INTEGER,
      visitas_30    INTEGER,
      nota          REAL,
      PRIMARY KEY (data, item_id)
    );

    CREATE TABLE IF NOT EXISTS sincronizacoes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      quando        TEXT,
      vendas_novas  INTEGER,
      vendas_totais INTEGER,
      anuncios      INTEGER,
      custos        INTEGER,
      duracao_ms    INTEGER,
      erro          TEXT
    );

    -- v46: uma linha por anuncio por varredura de promocoes. So ACUMULA (limpeza por retencao):
    -- e o que permite dizer "tinha promocao e deixou de ter". varredura_ok=0: a foto existe, mas
    -- nao entra em comparacao (varredura truncada ou anuncio com erro).
    CREATE TABLE IF NOT EXISTS promocoes_fotos (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      tirada_em                 TEXT NOT NULL,
      item_id                   TEXT NOT NULL,
      titulo                    TEXT,
      permalink                 TEXT,
      status_anuncio            TEXT,
      preco_atual               REAL,
      preco_cheio               REAL,
      promo_ativa_tipo          TEXT,
      promo_ativa_id            TEXT,
      promo_ativa_nome          TEXT,
      promo_ativa_fim           TEXT,
      promo_programada_tipo     TEXT,
      promo_programada_inicio   TEXT,
      promo_programada_fim      TEXT,
      propostas_abertas         INTEGER,
      propostas_json            TEXT,
      buybox_situacao           TEXT,
      buybox_status_ml          TEXT,
      buybox_preco_para_ganhar  REAL,
      buybox_atualizado_em      TEXT,
      varredura_ok              INTEGER NOT NULL DEFAULT 0,
      programadas_json          TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_promocoes_fotos_item ON promocoes_fotos(item_id, tirada_em);
  `);
  // v58: metricas dos anuncios por dia (aba Operacao).
  banco.exec(`
    -- Visitas de cada anuncio por dia. O ML devolve os ultimos 30 dias dia a dia; cada varredura
    -- regrava esses dias e o que ja saiu da janela fica guardado aqui.
    CREATE TABLE IF NOT EXISTS visitas_diarias (
      data     TEXT NOT NULL,
      item_id  TEXT NOT NULL,
      visitas  INTEGER NOT NULL,
      PRIMARY KEY (data, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_visitas_diarias_item ON visitas_diarias(item_id, data);

    -- Foto diaria de cada anuncio, como na "Gestao de anuncios" do ML: preco, quanto recebe,
    -- qualidade, experiencia de compra, catalogo e estoque. Uma por anuncio por dia (regravar o dia sobrescreve).
    CREATE TABLE IF NOT EXISTS fotos_anuncios (
      data                 TEXT NOT NULL,
      item_id              TEXT NOT NULL,
      titulo               TEXT,
      sku                  TEXT,
      permalink            TEXT,
      status               TEXT,
      tipo                 TEXT,
      preco                REAL,
      preco_agora          REAL,
      tarifa               REAL,
      frete                REAL,
      voce_recebe          REAL,
      custo                REAL,
      estoque              INTEGER,
      logistica            TEXT,
      qualidade            INTEGER,
      objetivos_pendentes  INTEGER,
      experiencia_texto    TEXT,
      experiencia_cor      TEXT,
      experiencia_problema INTEGER,
      catalogo             INTEGER,
      buybox               TEXT,
      tirada_em            TEXT,
      PRIMARY KEY (data, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_fotos_anuncios_item ON fotos_anuncios(item_id, data);
  `);
  // v47: a v46 guardava UMA programada; agora a lista. Banco da v46 ganha a coluna uma vez so.
  const colunas = banco.prepare('PRAGMA table_info(promocoes_fotos)').all() as Array<{ name: string }>;
  if (!colunas.some((c) => c.name === 'programadas_json')) {
    banco.exec('ALTER TABLE promocoes_fotos ADD COLUMN programadas_json TEXT');
  }
  // v89: preco sem desconto de cada venda (full_unit_price), para medir o efeito das promocoes.
  const colVendas = banco.prepare('PRAGMA table_info(vendas)').all() as Array<{ name: string }>;
  if (!colVendas.some((c) => c.name === 'preco_cheio')) {
    banco.exec('ALTER TABLE vendas ADD COLUMN preco_cheio REAL');
  }
}

export function abrirBanco(): DatabaseSync {
  if (db) return db;
  if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
  const { DatabaseSync: Banco } = carregarSqlite();
  db = new Banco(caminhoDoBanco());
  migrar(db);
  logger.info(`[BANCO] Aberto em ${caminhoDoBanco()}`);
  return db;
}

/**
 * O banco esta utilizavel? Devolve o motivo quando nao — sem lancar excecao.
 *
 * Existe pra /health poder responder, e pro servidor subir mesmo se o SQLite faltar. Derrubar o
 * boot por causa disso deixaria o servico inteiro fora do ar por um recurso que so parte das rotas
 * usa — e, num painel onde o deploy e manual, trocaria um problema visivel por um servico morto.
 */
export function estadoDoBanco(): { disponivel: boolean; caminho: string; node: string; motivo?: string; vendas?: number } {
  try {
    const banco = abrirBanco();
    const n = banco.prepare('SELECT COUNT(*) AS n FROM vendas').all() as Array<{ n: number }>;
    return { disponivel: true, caminho: caminhoDoBanco(), node: process.version, vendas: n[0]?.n ?? 0 };
  } catch (err: any) {
    return {
      disponivel: false,
      caminho: caminhoDoBanco(),
      node: process.version,
      motivo: err?.message || String(err),
    };
  }
}

export function fecharBanco(): void {
  db?.close();
  db = null;
}

// --------------------------------------------------------------- consulta segura

export class ConsultaInvalida extends Error {}

/** Palavras que mudam dados ou escapam do banco. Uma sozinha ja reprova a consulta. */
const PROIBIDAS = /\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|trigger)\b/i;

/**
 * Valida uma consulta antes de executar.
 *
 * A conexao ja poderia ser somente-leitura, mas a validacao existe alem disso: quem monta o SQL
 * aqui e um modelo de linguagem, e defesa em uma camada so e defesa nenhuma. Vale tambem contra o
 * acidente — um SQL gerado errado que apagaria a base sem nenhuma ma intencao.
 */
export function validarConsulta(sql: string): string {
  const limpo = (sql || '').trim().replace(/;+\s*$/, '');
  if (!limpo) throw new ConsultaInvalida('Consulta vazia.');

  // Mais de um comando: e assim que se esconde um DELETE atras de um SELECT.
  if (limpo.includes(';')) throw new ConsultaInvalida('Apenas um comando por consulta (sem ";" no meio).');
  if (!/^(select|with)\b/i.test(limpo)) throw new ConsultaInvalida('Apenas SELECT (ou WITH ... SELECT).');
  if (PROIBIDAS.test(limpo)) throw new ConsultaInvalida('A consulta contem um comando que altera dados. Somente leitura aqui.');

  return limpo;
}

export interface ResultadoDaConsulta {
  colunas: string[];
  linhas: any[];
  total: number;
  truncado: boolean;
}

/**
 * Executa um SELECT e devolve as linhas, com teto.
 *
 * O teto nao e detalhe: uma consulta sem WHERE numa tabela de vendas devolveria a base inteira pro
 * contexto do modelo — caro, lento, e ainda estouraria o limite de tokens no meio da resposta.
 */
export function consultar(sql: string, limite = 200): ResultadoDaConsulta {
  const limpo = validarConsulta(sql);
  const banco = abrirBanco();

  const stmt = banco.prepare(limpo);
  const todas = stmt.all() as any[];
  const linhas = todas.slice(0, limite);

  return {
    colunas: linhas.length > 0 ? Object.keys(linhas[0]) : [],
    linhas,
    total: todas.length,
    truncado: todas.length > linhas.length,
  };
}

/** O esquema em texto — e o que o modelo precisa ler pra escrever SQL que funcione. */
export function descreverEsquema(): string {
  const banco = abrirBanco();
  const tabelas = banco
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as Array<{ name: string; sql: string }>;

  return tabelas
    .map((t) => {
      const linhas = banco.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).all() as Array<{ n: number }>;
      return `${t.sql};\n-- ${linhas[0]?.n ?? 0} linha(s)`;
    })
    .join('\n\n');
}

// --------------------------------------------------------------- v46: fotos de promocoes

/** O banco abre? Sem lancar excecao: o acompanhamento cai para o comportamento da v45 se nao. */
export function bancoDisponivel(): boolean {
  try {
    abrirBanco();
    return true;
  } catch {
    return false;
  }
}

function dePromocaoLinha(r: any): FotoPromocao {
  let propostas: PropostaFoto[] = [];
  try {
    propostas = r.propostas_json ? JSON.parse(r.propostas_json) : [];
  } catch {
    propostas = [];
  }
  // Foto da v46 (sem a lista): usa a programada unica das colunas antigas, que ja traz o fim.
  let programadas: ProgramadaFoto[] = [];
  if (r.programadas_json) {
    try {
      programadas = JSON.parse(r.programadas_json);
    } catch {
      programadas = [];
    }
  } else if (r.promo_programada_tipo) {
    programadas = [
      { tipo: r.promo_programada_tipo, id: null, inicio: r.promo_programada_inicio ?? null, fim: r.promo_programada_fim ?? null, precoProposto: null, semEfeito: false },
    ];
  }
  return {
    itemId: r.item_id,
    tiradaEm: r.tirada_em,
    titulo: r.titulo ?? null,
    permalink: r.permalink ?? null,
    statusAnuncio: r.status_anuncio ?? null,
    precoAtual: r.preco_atual ?? null,
    precoCheio: r.preco_cheio ?? null,
    ativa: r.promo_ativa_tipo
      ? { tipo: r.promo_ativa_tipo, id: r.promo_ativa_id ?? null, nome: r.promo_ativa_nome ?? null, fim: r.promo_ativa_fim ?? null }
      : null,
    programadas,
    propostasAbertas: r.propostas_abertas ?? 0,
    propostas,
    buybox:
      r.buybox_situacao != null || r.buybox_status_ml != null || r.buybox_atualizado_em != null
        ? {
            situacao: r.buybox_situacao ?? null,
            statusMl: r.buybox_status_ml ?? null,
            precoParaGanhar: r.buybox_preco_para_ganhar ?? null,
            atualizadoEm: r.buybox_atualizado_em ?? null,
          }
        : null,
    varreduraOk: !!r.varredura_ok,
  };
}

/** Grava as fotos de uma varredura (transacao unica) e apaga o que passou da retencao. */
export function gravarFotosDePromocoes(fotos: FotoPromocao[], retencaoDias: number, agora = Date.now()): { gravadas: number; apagadas: number } {
  const banco = abrirBanco();
  const ins = banco.prepare(`
    INSERT INTO promocoes_fotos (
      tirada_em, item_id, titulo, permalink, status_anuncio, preco_atual, preco_cheio,
      promo_ativa_tipo, promo_ativa_id, promo_ativa_nome, promo_ativa_fim,
      promo_programada_tipo, promo_programada_inicio, promo_programada_fim,
      propostas_abertas, propostas_json,
      buybox_situacao, buybox_status_ml, buybox_preco_para_ganhar, buybox_atualizado_em, varredura_ok,
      programadas_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  banco.exec('BEGIN');
  try {
    for (const f of fotos) {
      ins.run(
        f.tiradaEm, f.itemId, f.titulo, f.permalink, f.statusAnuncio, f.precoAtual, f.precoCheio,
        f.ativa?.tipo ?? null, f.ativa?.id ?? null, f.ativa?.nome ?? null, f.ativa?.fim ?? null,
        f.programadas[0]?.tipo ?? null, f.programadas[0]?.inicio ?? null, f.programadas[0]?.fim ?? null,
        f.propostasAbertas, JSON.stringify(f.propostas),
        f.buybox?.situacao ?? null, f.buybox?.statusMl ?? null, f.buybox?.precoParaGanhar ?? null, f.buybox?.atualizadoEm ?? null,
        f.varreduraOk ? 1 : 0,
        JSON.stringify(f.programadas),
      );
    }
    const corte = new Date(agora - retencaoDias * 86400000).toISOString();
    const r = banco.prepare('DELETE FROM promocoes_fotos WHERE tirada_em < ?').run(corte);
    banco.exec('COMMIT');
    return { gravadas: fotos.length, apagadas: Number(r.changes ?? 0) };
  } catch (err) {
    banco.exec('ROLLBACK');
    throw err;
  }
}

/** Fotos da varredura mais recente (todas, validas ou nao). */
export function fotosDaUltimaVarredura(): FotoPromocao[] {
  const rows = abrirBanco()
    .prepare('SELECT * FROM promocoes_fotos WHERE tirada_em = (SELECT MAX(tirada_em) FROM promocoes_fotos)')
    .all();
  return rows.map(dePromocaoLinha);
}

/**
 * Fotos VALIDAS desde `desdeIso`, anteriores a varredura `ate` (exclusive), da mais nova para a mais
 * antiga, agrupadas por anuncio.
 */
export function historicoValido(desdeIso: string, ateIso: string): Map<string, FotoPromocao[]> {
  const rows = abrirBanco()
    .prepare('SELECT * FROM promocoes_fotos WHERE varredura_ok = 1 AND tirada_em >= ? AND tirada_em < ? ORDER BY item_id, tirada_em DESC')
    .all(desdeIso, ateIso);
  const m = new Map<string, FotoPromocao[]>();
  for (const r of rows) {
    const f = dePromocaoLinha(r);
    if (!m.has(f.itemId)) m.set(f.itemId, []);
    m.get(f.itemId)!.push(f);
  }
  return m;
}

/** Ultimas N fotos de um anuncio (validas ou nao), da mais nova para a mais antiga. */
export function ultimasFotosDoAnuncio(itemId: string, n: number): FotoPromocao[] {
  return abrirBanco()
    .prepare('SELECT * FROM promocoes_fotos WHERE item_id = ? ORDER BY tirada_em DESC, id DESC LIMIT ?')
    .all(itemId, n)
    .map(dePromocaoLinha);
}

// --------------------------------------------------------------- v58: metricas por anuncio por dia

export interface VisitaDoDia { data: string; itemId: string; visitas: number }

/** Regrava as visitas por dia (a janela de 30 dias do ML sobrescreve o que ja havia nesses dias). */
export function gravarVisitasDiarias(linhas: VisitaDoDia[]): number {
  if (!linhas.length) return 0;
  const banco = abrirBanco();
  const st = banco.prepare(`INSERT INTO visitas_diarias (data, item_id, visitas) VALUES (?,?,?)
    ON CONFLICT(data, item_id) DO UPDATE SET visitas = excluded.visitas`);
  banco.exec('BEGIN');
  try {
    for (const l of linhas) st.run(l.data, l.itemId, Math.max(0, Math.round(l.visitas)));
    banco.exec('COMMIT');
  } catch (err) {
    banco.exec('ROLLBACK');
    throw err;
  }
  return linhas.length;
}

export interface FotoDoAnuncio {
  data: string;
  itemId: string;
  titulo: string | null;
  sku: string | null;
  permalink: string | null;
  status: string | null;
  tipo: string | null;
  preco: number | null;
  precoAgora: number | null;
  tarifa: number | null;
  frete: number | null;
  voceRecebe: number | null;
  custo: number | null;
  estoque: number | null;
  /** 'full' | 'deposito' */
  logistica: string | null;
  qualidade: number | null;
  objetivosPendentes: number | null;
  experienciaTexto: string | null;
  experienciaCor: string | null;
  experienciaProblema: boolean | null;
  catalogo: boolean;
  buybox: string | null;
  tiradaEm: string;
}

const COLUNAS_FOTO = 'data,item_id,titulo,sku,permalink,status,tipo,preco,preco_agora,tarifa,frete,voce_recebe,custo,estoque,logistica,qualidade,objetivos_pendentes,experiencia_texto,experiencia_cor,experiencia_problema,catalogo,buybox,tirada_em';

export function gravarFotosAnuncios(fotos: FotoDoAnuncio[]): number {
  if (!fotos.length) return 0;
  const banco = abrirBanco();
  const st = banco.prepare(`INSERT OR REPLACE INTO fotos_anuncios (${COLUNAS_FOTO}) VALUES (${COLUNAS_FOTO.split(',').map(() => '?').join(',')})`);
  banco.exec('BEGIN');
  try {
    for (const f of fotos) {
      st.run(
        f.data, f.itemId, f.titulo, f.sku, f.permalink, f.status, f.tipo, f.preco, f.precoAgora, f.tarifa, f.frete,
        f.voceRecebe, f.custo, f.estoque, f.logistica, f.qualidade, f.objetivosPendentes, f.experienciaTexto,
        f.experienciaCor, f.experienciaProblema == null ? null : f.experienciaProblema ? 1 : 0, f.catalogo ? 1 : 0,
        f.buybox, f.tiradaEm,
      );
    }
    banco.exec('COMMIT');
  } catch (err) {
    banco.exec('ROLLBACK');
    throw err;
  }
  return fotos.length;
}

export function deLinhaDeFoto(r: any): FotoDoAnuncio {
  return {
    data: r.data, itemId: r.item_id, titulo: r.titulo ?? null, sku: r.sku ?? null, permalink: r.permalink ?? null,
    status: r.status ?? null, tipo: r.tipo ?? null, preco: r.preco ?? null, precoAgora: r.preco_agora ?? null,
    tarifa: r.tarifa ?? null, frete: r.frete ?? null, voceRecebe: r.voce_recebe ?? null, custo: r.custo ?? null,
    estoque: r.estoque ?? null, logistica: r.logistica ?? null, qualidade: r.qualidade ?? null,
    objetivosPendentes: r.objetivos_pendentes ?? null, experienciaTexto: r.experiencia_texto ?? null,
    experienciaCor: r.experiencia_cor ?? null,
    experienciaProblema: r.experiencia_problema == null ? null : !!r.experiencia_problema,
    catalogo: !!r.catalogo, buybox: r.buybox ?? null, tiradaEm: r.tirada_em,
  };
}

/** Data da foto mais recente (AAAA-MM-DD) ou null. */
export function dataDaUltimaFoto(): string | null {
  const r = abrirBanco().prepare('SELECT MAX(data) AS d FROM fotos_anuncios').all() as Array<{ d: string | null }>;
  return r[0]?.d ?? null;
}

export function fotosDoDia(data: string): FotoDoAnuncio[] {
  return abrirBanco().prepare('SELECT * FROM fotos_anuncios WHERE data = ?').all(data).map(deLinhaDeFoto);
}

export function fotosDoAnuncio(itemId: string, desde: string): FotoDoAnuncio[] {
  return abrirBanco().prepare('SELECT * FROM fotos_anuncios WHERE item_id = ? AND data >= ? ORDER BY data').all(itemId, desde).map(deLinhaDeFoto);
}

/** Somas de vendas (sem canceladas) por anuncio entre duas datas, inclusive. */
export function vendasPorAnuncioNoPeriodo(de: string, ate: string): Array<{ item_id: string; sku: string | null; titulo: string | null; pedidos: number; unidades: number; bruto: number; comissao: number; frete: number }> {
  return abrirBanco().prepare(`
    SELECT item_id, MAX(sku) AS sku, MAX(titulo) AS titulo, COUNT(DISTINCT order_id) AS pedidos,
           COALESCE(SUM(quantidade),0) AS unidades, COALESCE(SUM(bruto),0) AS bruto,
           COALESCE(SUM(comissao),0) AS comissao, COALESCE(SUM(frete),0) AS frete
    FROM vendas WHERE data >= ? AND data <= ? AND COALESCE(status,'') <> 'cancelled'
    GROUP BY item_id`).all(de, ate) as any[];
}

/** Pedidos distintos no periodo (um pedido com dois anuncios conta uma vez). */
export function pedidosNoPeriodo(de: string, ate: string): number {
  const r = abrirBanco().prepare(`SELECT COUNT(DISTINCT order_id) AS n FROM vendas WHERE data >= ? AND data <= ? AND COALESCE(status,'') <> 'cancelled'`).all(de, ate) as Array<{ n: number }>;
  return r[0]?.n ?? 0;
}

export function visitasPorAnuncioNoPeriodo(de: string, ate: string): Map<string, number> {
  const rows = abrirBanco().prepare('SELECT item_id, SUM(visitas) AS v FROM visitas_diarias WHERE data >= ? AND data <= ? GROUP BY item_id').all(de, ate) as Array<{ item_id: string; v: number }>;
  return new Map(rows.map((r) => [r.item_id, Number(r.v) || 0]));
}

/** Serie diaria da conta (ou de um anuncio): faturamento, unidades, pedidos e visitas. */
export function serieDiaria(de: string, ate: string, itemId?: string): Array<{ data: string; bruto: number; unidades: number; pedidos: number; visitas: number }> {
  const banco = abrirBanco();
  const filtroV = itemId ? 'AND item_id = ?' : '';
  const argsV = itemId ? [de, ate, itemId] : [de, ate];
  const vendas = banco.prepare(`SELECT data, COALESCE(SUM(bruto),0) AS bruto, COALESCE(SUM(quantidade),0) AS unidades, COUNT(DISTINCT order_id) AS pedidos
    FROM vendas WHERE data >= ? AND data <= ? AND COALESCE(status,'') <> 'cancelled' ${filtroV} GROUP BY data`).all(...argsV) as any[];
  const visitas = banco.prepare(`SELECT data, SUM(visitas) AS visitas FROM visitas_diarias WHERE data >= ? AND data <= ? ${filtroV} GROUP BY data`).all(...argsV) as any[];
  const porDia = new Map<string, { data: string; bruto: number; unidades: number; pedidos: number; visitas: number }>();
  for (let d = de; d <= ate; d = new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10)) {
    porDia.set(d, { data: d, bruto: 0, unidades: 0, pedidos: 0, visitas: 0 });
  }
  for (const v of vendas) { const x = porDia.get(v.data); if (x) { x.bruto = Math.round(Number(v.bruto) * 100) / 100; x.unidades = Number(v.unidades); x.pedidos = Number(v.pedidos); } }
  for (const v of visitas) { const x = porDia.get(v.data); if (x) x.visitas = Number(v.visitas); }
  return [...porDia.values()];
}

/** Custo por SKU guardado do Tiny (tabela custos). */
export function custosPorSku(): Map<string, number> {
  const rows = abrirBanco().prepare('SELECT sku, custo FROM custos WHERE custo IS NOT NULL').all() as Array<{ sku: string; custo: number }>;
  return new Map(rows.map((r) => [r.sku, r.custo]));
}

/** v89: vendas por anuncio, mes e preco (sem canceladas), para o historico de promocoes. */
export interface VendaPorPreco {
  item_id: string;
  titulo: string | null;
  sku: string | null;
  mes: string;
  preco: number;
  preco_cheio: number | null;
  unidades: number;
  bruto: number;
  comissao: number;
  frete: number;
  unidades_com_frete: number;
  dias: number;
}
export function vendasPorMesEPreco(de: string): VendaPorPreco[] {
  return abrirBanco().prepare(`
    SELECT item_id, MAX(titulo) AS titulo, MAX(sku) AS sku, substr(data,1,7) AS mes, ROUND(preco_unitario,2) AS preco,
           MAX(preco_cheio) AS preco_cheio, COALESCE(SUM(quantidade),0) AS unidades, COALESCE(SUM(bruto),0) AS bruto,
           COALESCE(SUM(comissao),0) AS comissao, COALESCE(SUM(frete),0) AS frete,
           COALESCE(SUM(CASE WHEN frete IS NOT NULL THEN quantidade ELSE 0 END),0) AS unidades_com_frete,
           COUNT(DISTINCT data) AS dias
    FROM vendas WHERE data >= ? AND COALESCE(status,'') <> 'cancelled' AND preco_unitario > 0
    GROUP BY item_id, mes, ROUND(preco_unitario,2)`).all(de) as any[];
}
/** v89: data da venda mais antiga guardada. */
export function primeiraVenda(): string | null {
  const r = abrirBanco().prepare('SELECT MIN(data) AS d FROM vendas').all() as Array<{ d: string | null }>;
  return r[0]?.d ?? null;
}

/** v116: vendas de um anuncio por dia (unidades e preco medio pago), sem canceladas. */
export interface VendaDoDia { data: string; unidades: number; preco: number }
export function serieDeVendasDoAnuncio(itemId: string, desde: string): VendaDoDia[] {
  const r = abrirBanco()
    .prepare(`SELECT data AS d, COALESCE(SUM(quantidade),0) AS u, SUM(preco_unitario * COALESCE(quantidade,1)) / NULLIF(SUM(COALESCE(quantidade,1)),0) AS p
      FROM vendas WHERE item_id = ? AND data >= ? AND COALESCE(status,'') <> 'cancelled' AND preco_unitario > 0 AND data IS NOT NULL
      GROUP BY data ORDER BY data`)
    .all(itemId, desde) as Array<{ d: string; u: number; p: number | null }>;
  return r.map((x) => ({ data: String(x.d), unidades: Number(x.u) || 0, preco: Math.round((Number(x.p) || 0) * 100) / 100 }));
}

/** v117: preco de venda do anuncio em cada dia, das fotos diarias (preco_agora; senao o preco). */
export function precosDiariosDoAnuncio(itemId: string, desde: string): Map<string, number> {
  const r = abrirBanco()
    .prepare(`SELECT data AS d, COALESCE(preco_agora, preco) AS p FROM fotos_anuncios WHERE item_id = ? AND data >= ? AND COALESCE(preco_agora, preco) > 0`)
    .all(itemId, desde) as Array<{ d: string; p: number }>;
  return new Map(r.map((x) => [String(x.d), Number(x.p)]));
}

/** v64: unidades vendidas (sem canceladas) de um anuncio entre duas datas YYYY-MM-DD, inclusive. */
export function unidadesDoAnuncioNoPeriodo(itemId: string, de: string, ate: string): number {
  const r = abrirBanco()
    .prepare(`SELECT COALESCE(SUM(quantidade),0) AS u FROM vendas WHERE item_id = ? AND data >= ? AND data <= ? AND COALESCE(status,'') <> 'cancelled'`)
    .all(itemId, de, ate) as Array<{ u: number }>;
  return Number(r[0]?.u) || 0;
}

/**
 * v95: pedidos antigos do ML em que o anuncio foi o UNICO item, do mais recente ao mais antigo. Servem para
 * descobrir no Tiny o produto ligado a anuncios que nao venderam nos ultimos 30 dias.
 */
export function pedidosSozinhosDoAnuncio(itemId: string, n = 3): Array<{ orderId: string; quantidade: number }> {
  const r = abrirBanco()
    .prepare(`SELECT v.order_id AS o, COALESCE(v.quantidade,1) AS q FROM vendas v
      WHERE v.item_id = ? AND COALESCE(v.status,'') <> 'cancelled'
        AND (SELECT COUNT(*) FROM vendas w WHERE w.order_id = v.order_id) = 1
      ORDER BY v.data_criacao DESC LIMIT ?`)
    .all(itemId, n) as Array<{ o: string; q: number }>;
  return r.map((x) => ({ orderId: String(x.o), quantidade: Number(x.q) || 1 }));
}

/**
 * v100: frete pago pelo vendedor por unidade, nas vendas do anuncio ja gravadas (coluna frete, rateada
 * quando o envio e resolvido). Serve para o anuncio com envio por conta do comprador, em que o ML ainda
 * cobra uma parte do frete do vendedor. null quando nao ha venda com frete resolvido.
 */
export function fretePorUnidadeNoBanco(itemId: string, dias = 90): { porUnidade: number; unidades: number } | null {
  const desde = new Date(Date.now() - dias * 86400000).toISOString().slice(0, 10);
  const r = abrirBanco()
    .prepare(`SELECT SUM(frete) AS f, SUM(COALESCE(quantidade,1)) AS q FROM vendas
      WHERE item_id = ? AND frete IS NOT NULL AND COALESCE(status,'') <> 'cancelled' AND data >= ?`)
    .get(itemId, desde) as { f: number | null; q: number | null } | undefined;
  if (!r || r.f == null || !r.q) return null;
  return { porUnidade: Math.round((r.f / r.q) * 100) / 100, unidades: Number(r.q) };
}

/** v100: ultimos envios do anuncio (pedido com so este anuncio), para conferir o frete na rota de diagnostico. */
export function enviosDoAnuncio(itemId: string, n = 5): Array<{ orderId: string; shipmentId: string; quantidade: number; frete: number | null }> {
  const r = abrirBanco()
    .prepare(`SELECT v.order_id AS o, v.shipment_id AS s, COALESCE(v.quantidade,1) AS q, v.frete AS f FROM vendas v
      WHERE v.item_id = ? AND v.shipment_id IS NOT NULL AND COALESCE(v.status,'') <> 'cancelled'
        AND (SELECT COUNT(*) FROM vendas w WHERE w.order_id = v.order_id) = 1
      ORDER BY v.data_criacao DESC LIMIT ?`)
    .all(itemId, n) as Array<{ o: string; s: string; q: number; f: number | null }>;
  return r.map((x) => ({ orderId: String(x.o), shipmentId: String(x.s), quantidade: Number(x.q) || 1, frete: x.f }));
}

/**
 * v103/v104: vendas dos ultimos `dias` por anuncio e preco pago, com o preco cheio. O pedido do ML nao traz o preco cheio
 * (full_unit_price vem vazio), entao a v104 usa o preco cheio do anuncio NO DIA da venda, das fotos diarias
 * (fotos_anuncios.preco; senao promocoes_fotos.preco_cheio), do dia da venda ou do mais proximo antes dele.
 * `origem`: 'venda' = veio no pedido; 'foto' = foto do dia; null = sem referencia.
 */
export interface VendaPorPrecoPago { itemId: string; preco: number; precoCheio: number | null; unidades: number; origem?: 'venda' | 'foto' | null }
export function vendasPorPrecoPago(dias = 30, itemId?: string): VendaPorPrecoPago[] {
  const desde = new Date(Date.now() - dias * 86400000).toISOString().slice(0, 10);
  const r = abrirBanco().prepare(`
    WITH v AS (
      SELECT v.item_id AS i, ROUND(v.preco_unitario,2) AS p, COALESCE(v.quantidade,1) AS q, v.preco_cheio AS pc,
        (SELECT f.preco FROM fotos_anuncios f WHERE f.item_id = v.item_id AND f.data <= v.data AND f.preco > 0 ORDER BY f.data DESC LIMIT 1) AS fa,
        (SELECT pf.preco_cheio FROM promocoes_fotos pf WHERE pf.item_id = v.item_id AND substr(pf.tirada_em,1,10) <= v.data AND pf.preco_cheio > 0 ORDER BY pf.tirada_em DESC LIMIT 1) AS fp
      FROM vendas v WHERE v.data >= ? AND COALESCE(v.status,'') <> 'cancelled' AND v.preco_unitario > 0 ${itemId ? 'AND v.item_id = ?' : ''}
    )
    SELECT i, p, ROUND(COALESCE(pc, fa, fp),2) AS c, CASE WHEN pc IS NOT NULL THEN 'venda' WHEN COALESCE(fa, fp) IS NOT NULL THEN 'foto' ELSE NULL END AS o,
      SUM(q) AS u
    FROM v GROUP BY i, p, c, o`).all(...(itemId ? [desde, itemId] : [desde])) as Array<{ i: string; p: number; c: number | null; o: 'venda' | 'foto' | null; u: number }>;
  return r.map((x) => ({ itemId: String(x.i), preco: Number(x.p), precoCheio: x.c == null ? null : Number(x.c), unidades: Number(x.u), origem: x.o ?? null }));
}
