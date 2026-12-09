# tiny-analytics

> **v108 (2026-12-09):** radar de produtos — **mais vendidos do Google Shopping** como fonte. Uma consulta por foto ao relatório
> oficial `best_sellers_product_cluster_view` da Merchant API traz o ranking semanal do Brasil nas categorias principais do Google,
> com a posição da semana anterior e se a procura subiu. Produto parecido (pelo título) com uma ideia do radar conta como mais uma
> fonte e soma até 17 pontos; no pé da aba entra o bloco "Em alta no Google Shopping" (quem entrou, subiu 3+ posições ou está com
> procura crescendo), com filtro por categoria. Variáveis: `GOOGLE_MERCHANT_ID` (número da conta do Merchant Center) e
> `GOOGLE_MERCHANT_CREDENCIAL` (JSON da conta de serviço do Google Cloud, inteiro ou em base64; a conta de serviço entra como
> usuária do Merchant Center). Opcionais: `GOOGLE_MERCHANT_EMAIL` (registro do projeto na Merchant API, feito sozinho na primeira
> recusa), `GOOGLE_MERCHANT_CATEGORIAS` (ids de categorias mais finas), `RADAR_GOOGLE_PRODUTOS=2000`. Campos conferidos no documento
> de descoberta da API; **não conferido com conta real** se o Brasil tem ranking nem os requisitos mínimos que o Google exige da
> conta: se recusar, o motivo aparece em "Detalhes técnicos" e em `/debug/radar-produtos?key=`.

> **v89 (2026-12-07):** aba Promoções ganha o bloco **"📈 Promoção vale a pena? Histórico de vendas"**. Mostra, por anúncio, os meses com promoção (metade ou mais das vendas com 3%+ de desconto) contra os meses sem promoção: vendas por dia, quanto recebeu por dia (pago − tarifa − frete), desconto médio, veredito (compensou, não compensou, deu na mesma, falta comparação) e o detalhe mês a mês. O desconto de cada venda vem do `full_unit_price` do pedido, guardado na nova coluna `vendas.preco_cheio`; venda antiga sem ele usa o preço de referência do anúncio. Botão **"Buscar 12 meses de vendas no ML"**: busca em segundo plano, semana a semana, sem consultar frete (estimado pela média do anúncio). Rotas `GET /api/promocoes/historico-precos` e `POST /api/promocoes/historico-precos/buscar`.

> **v88 (2026-12-07):** Adesão automática ganha a regra **"anúncio sem nenhuma promoção"** (desligada por padrão). Ligada, em anúncio sem promoção ativa nem programada, entra na proposta que deixa o vendedor recebendo mais, mesmo que reduza o que recebe hoje. Limites: nunca dá prejuízo, desconto até `descontoMaxPct` (padrão 15%) do preço de hoje e, com custo no Tiny, lucro ≥ margem mínima. Em empate, vai a que dura mais. Vale também na simulação.

> **v87 (2026-12-07):** conserta o **"Rodar agora"** da Adesão automática. Antes o botão esperava a rodada inteira; com o Aderir sozinho ligado isso passava do tempo do proxy e nada aparecia. Agora `POST /api/promocoes/auto/rodar` responde na hora (202), a rodada segue no servidor e o painel mostra "Rodando…" e atualiza a cada 3 s. Ao terminar mostra o resultado da última rodada (adesões, recusas, simuladas e por que as outras ficaram de fora) ou o motivo de não ter rodado (chaves desligadas, sem varredura, ML desconectado). `GET /api/promocoes/auto` ganha `naoRodou` e `falhou`.

> **v85 (2026-12-07):** aba Promoções ganha o bloco **"Histórico de adesões"**: cada promoção em que o sistema entrou, pelo botão Participar ou pela adesão automática, com data, anúncio, promoção, preço antes e na promoção, quanto rende a mais por venda, vendas desde a adesão e se o ML aceitou ou recusou (com o motivo). Filtros: todas, automáticas, pelo botão, recusadas. Rota nova `GET /api/promocoes/historico`. O registro (`data/promocoes-adesoes.json`) passa a guardar a conta da aba na hora da adesão (`conta`); adesões anteriores ficam sem ela.

> **v84 (2026-12-06):** botão **"Perguntar à IA"** no pé do menu lateral (`mcs-menu.js` v2.1.1; visual no `mcs-tema.css`). Abre ao lado o chat do Gerente IA, que sabe em que tela você está, explica a tela e dá dicas com os dados. Login do chat = e-mail e senha da Central de Ocorrências. Nada muda no funcionamento deste serviço.

> **v75 (2026-12-05):** radar de produtos — **YouTube** como fonte de procura. Para os 5 produtos mais vendidos de cada tema, busca
> os vídeos publicados nos últimos 30 dias no Brasil (YouTube Data API v3, oficial) e soma as visualizações dos 10 mais vistos.
> Com 1.000+ visualizações conta como mais uma fonte e soma até 15 pontos; a aba ganha a coluna "YouTube (30 dias)" com link para o
> vídeo mais visto. Variável: `YOUTUBE_API_KEY` (Google Cloud > APIs > YouTube Data API v3 > chave de API); opcional
> `RADAR_YOUTUBE_POR_TEMA=5`. Cota: cada busca custa 100 das 10.000 unidades diárias (uma foto = ~6.000); a mesma consulta feita no
> mesmo dia é reaproveitada, e se a cota acabar o radar segue sem o YouTube. `/debug/radar-produtos?key=&tema=` mostra também a
> resposta crua do YouTube (formato ainda não conferido com chave real).
>
> **v74 (2026-12-05):** radar de produtos — sem a AliExpress ligada, as colunas "AliExpress (origem)" e "Venda ÷ origem" ficavam
> vazias. Agora só aparecem com a fonte ligada, e entram duas colunas com o que a Shopee já entrega: **Faturou na Shopee (estimado)**
> (preço de hoje × total vendido, ordem de grandeza) e **Parecidos** (outros anúncios parecidos entre os mais vendidos do tema, sinal
> de várias lojas vendendo a mesma coisa; soma até 12 pontos na nota). A nota do produto (★) aparece na coluna Shopee. Vale para a
> foto já guardada, sem nova busca. **Categoria do ML por tema:** saía só do texto do tema e o ML errava com temas vagos ("academia
> em casa" trazia livros). Agora os 6 mais vendidos da Shopee do tema votam (o ML prevê a categoria de cada título e ganha a mais
> votada); o texto do tema fica de reserva e a subida de categoria para em 2 níveis. A aba mostra o nome da categoria usada
> ("4º em Carregadores"). Esta parte vale a partir da próxima busca.
> O aviso "N tema(s) com fonte que não respondeu" saiu do topo da aba; os erros ficam numa linha fechada no rodapé ("Detalhes
> técnicos da última busca").
>
> **v73 (2026-12-05):** radar de produtos — (1) a aba recebia só as 100 ideias de maior nota de todos os temas juntos, então ao
> filtrar um tema (ex.: acessórios carro) sumiam os mais vendidos do ML dele e parte da Shopee; agora vem tudo; (2) a nota por
> vendas da Shopee batia no teto com 7,7 mil vendidos (tudo com 35): nova escala, 1 mil = 21, 10 mil = 28, 100 mil = 35;
> (3) segunda passada no fim da busca, após 15 s, só nos temas em que a Shopee respondeu "System Error".
>
> **v72 (2026-12-05):** radar de produtos — (1) "+0 na semana" em tudo depois de duas buscas no mesmo dia: a comparação agora é com a
> foto mais recente que tenha pelo menos 5 dias a menos (sem ela, não mostra "na semana" nem "novo"), e o arquivo guarda só a última
> foto de cada dia; (2) busca em alta de uma palavra só ("cachorro") casava com quase todo produto do tema: agora só contam buscas
> de 2 ou mais palavras; (3) **preço do ML:** conferido com `/debug/mercado/preco` que o ML não entrega o preço dos concorrentes a este
> app (`buy_box_winner` null e 403 "At least one policy returned UNAUTHORIZED" em `/products/{id}/items`). A coluna passa a mostrar
> "ver preço ↗" com o link da página do produto (`mercadolivre.com.br/p/{id}`), e o radar para de repetir a chamada bloqueada.
>
> **v71 (2026-12-05):** radar de produtos — temas sem dado do ML ("Dimension CATEGORY with id MLB… not found" em pet, cozinha,
> ferramentas, camping). O ML não tem lista de mais vendidos/buscas para toda categoria; agora o radar tenta as categorias previstas
> para o tema e, para cada uma, as que ficam acima dela, até achar uma com lista. Shopee ("error [10000]: System Error", que vai e
> volta): duas novas tentativas (3 s e 8 s) em vez de uma.
>
> **v70 (2026-12-05):** radar de produtos — o preço do ML continuava vazio na v68. Agora tenta também a faixa de preço do produto
> (`buy_box_winner_price_range`) e os produtos filhos (`children_ids`, quando o mais vendido é um produto "pai" com variações).
> `/debug/mercado/preco?key=&tema=pet` mostra a resposta crua do ML para os 3 primeiros da lista (formato ainda não conferido).
> Os erros por tema agora aparecem abertos na aba e dizem qual chamada falhou (categoria, mais vendidos ou buscas, em vez de só
> "Mercado Livre"); Shopee e AliExpress ganham uma segunda tentativa após 3 s e há uma pausa entre os temas.
>
> **v68 (2026-12-05):** preço do Mercado Livre no Radar de produtos e no radar de mercado. O ML devolve muitos produtos de
> catálogo sem `buy_box_winner`, e o preço ficava vazio ("—"). Agora, sem ele, vale o menor preço entre os anúncios do produto
> (`/products/{id}/items`). Vale a partir da próxima busca.
>
> **v67 (2026-12-05):** aba **Radar de produtos** — ideias de produto novo para vender. Toda segunda de manhã guarda, para cada tema
> (pet, casa, cozinha…; editável na aba), os mais vendidos da Shopee, os mais pedidos da AliExpress (preço na origem) e os mais
> vendidos + buscas em alta da categoria do ML, e cruza pelo título: quanto mais fontes apontam o mesmo produto, mais pontos. Com a
> foto anterior mostra "vendidos na semana" (Shopee) e quem entrou/subiu no ML. Só APIs oficiais, somente leitura; fonte sem
> credencial fica desligada. Variáveis: `SHOPEE_AFILIADO_APP_ID`, `SHOPEE_AFILIADO_SECRET` (Shopee Afiliados > Open API),
> `ALIEXPRESS_APP_KEY`, `ALIEXPRESS_APP_SECRET`, `ALIEXPRESS_TRACKING_ID` (AliExpress Open Platform, app de afiliado); opcionais
> `RADAR_PRODUTOS_POR_TERMO=20`, `RADAR_PRODUTOS_FOTOS_RETENCAO=12`. Rotas: `GET /api/radar-produtos`, `POST /api/radar-produtos/foto`,
> `PUT /api/radar-produtos/temas`, `/debug/radar-produtos?key=&tema=pet` (resposta crua da Shopee e da AliExpress — formato ainda
> não conferido com credenciais reais). Ferramenta do Gerente: `radar_produtos`. Dados em `data/radar-produtos.json`.
>
> **v64 (2026-12-04):** conexão com o Tiny não cai mais sozinha. O refresh token do Tiny vale ~1 dia e os custos são lidos
> uma vez por dia, então ele expirava entre uma leitura e outra ("Tiny recusou o token (400): Token is not active"). Agora o token
> é renovado a cada 3h (como no tiny-pedidos-nf); se o login morrer mesmo assim, é apagado e o painel mostra "Tiny desconectado ·
> Reconectar o Tiny" no topo e um botão "Reconectar o Tiny" nos erros das abas Custos e Compras.
>
> **v63 (2026-12-03):** o ML descontinuou o multiget `GET /items?ids=` (403 "Resource deprecated - client no longer allowed to
> consume this resource"). A leitura de anúncios em lote (`getItemsAttributes`, `getItemsSkus`) passou para `GET /items/bulk?ids=`
> (até 20, resposta `[{ id, status_code, body }]`, campos com prefixo `body.`), com o multiget antigo só como última tentativa.
> Afetava a foto da aba Operação e todas as varreduras que leem os anúncios (conversão, catálogo, notas, margem, promoções).
>
> **v62 (2026-12-03):** botão **"Tirar foto agora"** na aba Operação: tira a foto dos anúncios na hora, sem esperar a rodada das 6h.
> Roda em segundo plano (alguns minutos) e o painel mostra "X de Y anúncios" até terminar e recarregar. Rotas: `POST /api/operacao/foto`
> (começa) e `GET /api/operacao/foto` (andamento, última foto e último erro).
>
> **v61 (2026-12-03):** a foto diária da aba Operação falhava com "Resource deprecated - client no longer allowed to consume
> this resource": o ML passou a recusar campo(s) no multiget `/items?ids=` (suspeito: `health`). `getItemsAttributes` agora tenta
> com todos os campos, depois sem `health`, depois sem filtro (mesma saída que a v53 deu ao SKU). A foto diz a etapa no erro e,
> depois de uma falha, espera 3h para tentar de novo.
>
> **v58 (2026-12-03):** **Aba Operação** — as métricas da "Gestão de anúncios" do ML guardadas por dia. Tabelas novas no
> banco: `visitas_diarias` (visitas de cada anúncio por dia, gravadas pela varredura de conversão a partir do detalhe diário de 30
> dias que o ML já devolve) e `fotos_anuncios` (uma foto por anúncio por dia, a partir das 6h de Brasília: preço, preço com promoção,
> tarifa, frete, "você recebe", custo, estoque, Full/depósito, qualidade e objetivos pendentes de `/item/{id}/performance`,
> experiência de compra de `/reputation/items/{id}/purchase_experience/integrators`, catálogo ganhando/perdendo).
> A aba mostra o período (7 ou 30 dias, terminando ontem) contra o anterior — faturamento, pedidos, unidades, ticket, visitas,
> conversão, líquido e lucro (só onde há custo) —, gráfico de 60 dias, saúde dos anúncios, os que mais faturaram e a lista de
> **anúncios que precisam de atenção** (sem estoque, estoque acabando, prejuízo, margem baixa, perdendo no catálogo, vendas/visitas/
> conversão caindo, muita visita e pouca venda, experiência ruim, qualidade baixa), cada um com o que fazer e a evolução por dia.
> Rotas: `GET /api/operacao?dias=7|30`, `GET /api/operacao/anuncio/:itemId?dias=60`, `/debug/operacao/foto?key=` (tira a foto agora),
> `/debug/operacao/ml/:itemId?key=` (resposta crua de qualidade e experiência — formato ainda não conferido nesta conta).
> Ferramentas do Gerente: `operacao_geral` e `anuncios_precisando_atencao`. Limites por variável (opcionais): `OPERACAO_QUEDA_PCT=30`,
> `OPERACAO_MIN_VENDAS=5`, `OPERACAO_MIN_VISITAS=100`, `OPERACAO_ESTOQUE_DIAS=15`, `OPERACAO_QUALIDADE_MIN=70`, `OPERACAO_MARGEM_MIN_PCT=10`.
>
> **v57 (2026-11-27):** **Mercado do ML** (fora dos nossos anúncios), para o Gerente IA. Ferramentas novas: `mercado_mais_vendidos`
> (os 20 mais vendidos de uma categoria, por id ou nome, marcando o que é nosso), `mercado_tendencias` (o que estão buscando na
> semana), `mercado_concorrencia` (todos os vendedores e preços de um produto de catálogo, comparados com o nosso),
> `mercado_busca` (busca normal; se o ML recusar, cai para o catálogo) e `mercado_radar` (compara a foto desta semana com a
> anterior). A foto das categorias com mais anúncios da MCS (`MERCADO_MAX_CATEGORIAS`, padrão 8) é tirada toda segunda a partir
> das 6h de Brasília e guardada em `data/mercado-fotos.json` (`MERCADO_FOTOS_RETENCAO`, padrão 26). O ML não informa quantas
> unidades o concorrente vendeu. Teste: `/debug/mercado?key=...` (resposta crua de cada rota do ML) e `/debug/mercado/radar?key=...&foto=1`.

> **v56 (2026-11-19):** Configuração do backup mais tolerante: `BACKUP_BASE_URL` (ou `BACKUP_URL`) e `BACKUP_API_KEY` (ou `BACKUP_PANEL_API_KEY`/`PANEL_API_KEY`) são lidas sem espaços nem aspas em volta, e a URL ganha `https://` se faltar. O `/health` mostra se o serviço enxerga as duas (`backup.url`, `backup.chaveConfigurada`, sem mostrar a chave). O aviso da aba Custos diz qual variável falta e lembra que mudar o ambiente pede novo deploy. Sem imposto, a aba pergunta de novo ao backup ao abrir (antes ficava presa no primeiro resultado até "Refazer agora").

> **v55 (2026-11-19):** Aba Custos: a margem passa a ser **por venda** ("Margem / venda" = você recebe hoje − custo − imposto sobre o preço de hoje; sem os dados do ML, a média dos 30 dias, marcada com *), e Margem % = margem ÷ preço de venda. O total dos 30 dias fica embaixo, menor. Campos novos na linha: `margemUnitaria`, `margemUnitariaPct`, `margemUnitariaBase`, `margemUnitariaComImposto`.

> **v54 (2026-11-19):** Aba Custos por ANÚNCIO: a tabela dos que mais faturam passa a ter uma linha por anúncio (50), com o SKU junto e quantos anúncios vendem o mesmo produto, e os dados da Gestão de anúncios do ML: preço e preço em promoção, tipo (Clássico/Premium), tarifa e frete, **"Você recebe"** (preço − tarifa − frete, a mesma conta da aba Promoções), visitas, vendas e conversão de 7 dias, estoque e qualidade. **Custo digitado no painel**: por produto (SKU) ou só para um anúncio, guardado em `data/custos-manuais.json`; vale no lugar do Tiny na margem, nas fichas de lucro (promoções, Gerente e Central) e o Tiny não é alterado (`GET /api/custos/manuais`, `POST /api/custos/manual`, `POST /api/custos/manual/remover`). Sem imposto disponível, a margem aparece antes do imposto em vez de "—".

> **v53 (2026-11-19):** `GET /api/skus` devolve o SKU e o título de cada anúncio ativo, sem custo e sem vendas (cache de 6h, `?refresh=1` recoleta), para o Gerente juntar anúncios do mesmo produto no relatório de saúde. A margem passa a dizer em qual etapa falhou (lista de anúncios, SKU, custo no Tiny ou vendas), e a leitura de SKU tenta formas mais simples quando o ML recusa um campo ("Resource deprecated").

> **v52 (2026-11-17):** **lucro por produto num lugar só.** Fichas por SKU (custo do Tiny + % de imposto real das notas, via backup) em `GET /api/custos/fichas` e `GET /api/custos/lucro`, lidas pela Central de Ocorrências, pela aba Promoções e pelo Gerente. A aba Promoções ganha a coluna "Lucro / venda", a etiqueta "⚠️ prejuízo" e o filtro "Dão prejuízo"; a ferramenta `promocoes_do_ml` traz `lucroPorVenda`/`daPrejuizo` e aceita `apenas_prejuizo`.

> **v51 (2026-11-15):** aba **Compras**: planejamento da próxima importação por produto (SKU), somando todas as lojas. Vendas por mês vêm das notas fiscais de saída guardadas no backup (`/painel/api/impostos`, mês a mês; kit vendido conta nos componentes, pela estrutura do kit no Tiny), estoque do Tiny (`/estoque/{id}`, produto a produto, em segundo plano, uma vez por dia; o app do Tiny precisa de leitura de Estoque), custo do Tiny e última nota de importação. Mostra situação (em falta, pedir já, pedir em breve, em dia, excesso, parado), dias de estoque, data em que acaba, data limite para pedir, quantidade sugerida, investimento e dinheiro parado. Prazo da importação, cobertura do pedido e folga são editáveis na tela (padrão `COMPRAS_PRAZO_DIAS=90`, `COMPRAS_COBERTURA_DIAS=90`, `COMPRAS_SEGURANCA_DIAS=30`; excesso acima de `COMPRAS_EXCESSO_DIAS=365`). Usa as mesmas `BACKUP_BASE_URL`/`BACKUP_API_KEY` da v50. Cache em `data/compras.json`. Rota `GET /api/compras` e ferramenta `planejamento_de_compras` para o Gerente. Só leitura.

> **v50 (2026-11-14):** aba **Custos** com o diagnóstico de custos (etapa 1 da análise de custos): quanto do faturamento tem custo no Tiny, o imposto que saiu de fato nas notas de venda (lido do backup do Tiny, `BACKUP_BASE_URL` + `BACKUP_API_KEY` = a `PANEL_API_KEY` do backup 0.10.0), produtos com custo do Tiny longe da nota de importação, preço de custo × custo médio divergentes, kits sem custo e os 30 produtos que mais faturam com custo, imposto e margem. Só leitura. Rota `GET /api/custos/diagnostico` e ferramenta `diagnostico_de_custos` para o Gerente.

> **v49 (2026-11-09):** filtros da aba Promoções passam a contar e escolher anúncios: "Vale a pena aderir" (há proposta que rende mais que a atual), "Já no melhor", "Sem promoção ativa", além dos antigos. Novos seletores de tipo de promoção e de ordenação (maior ganho, prazo para aderir, nome). Abre em "Todos", ordenado pelo maior ganho; o cabeçalho do anúncio mostra "até +R$ X por venda". A varredura agora guarda também os anúncios sem nenhuma promoção (`semPromocao`), que entram em "Sem promoção ativa" e no filtro "Sem nenhuma oferta do ML", os que mais vendem primeiro.

> **v48 (2026-11-07):** na aba Promoções, cada anúncio mostra no cabeçalho a promoção EM VIGOR (ou "sem promoção ativa") e avisa quando nenhuma proposta é melhor que a atual; a linha ativa mostra "em vigor" em vez de +R$ 0,00.
>
> **v47 (2026-11-06):** o acompanhamento sai da aba Promoções (que volta ao formato da v45, com uma linha de resumo e link) e ganha a aba **Acompanhamento**: **vence em breve agrupado por promoção + dia do fim** (grupo recolhido; ao abrir, uma linha por anúncio com só a melhor substituta — maior "você recebe" entre as propostas abertas sem `semEfeito`, calculada pelo cache atual — e "+N outras"), **ficou sem promoção** por anúncio, **prazo para aderir acabando** (nova situação `PRAZO_ADERIR_ACABANDO`: proposta aberta e interessante — ML banca parte ou "vs. hoje" ≥ 0 —, nunca `semEfeito`, fora se o anúncio já participa dela, sem prazo informado não entra, nem anúncio pausado/finalizado; uma linha por anúncio + proposta; vem do cache de promoções, então continua aparecendo se o banco estiver fora do ar) e **sem data de fim** (recolhido, agrupado por promoção). Os nomes dos tipos são os da aba Promoções (`ROTULO_DO_TIPO`). **Correção da "coberta":** uma programada só cobre a ativa se começar até 2h depois do fim dela (início no passado vale), **terminar depois** do fim da ativa (ou não ter fim) e não for `semEfeito`; a foto passa a guardar a lista de programadas (`programadas_json`, coluna adicionada na migração; fotos da v46 usam a programada única antiga). `GET /api/promocoes/acompanhamento` mantém os campos da v46 e ganha `grupos`, `prazoAderir[]` e `semDataPorPromocao[]`; `promocoes_vencendo` devolve o `resumoEmTexto` agrupado (títulos ⏳ Vencendo / 🚫 Ficou sem promoção / 📅 Prazo para aderir acabando; grupo 100% coberto e sem-data ficam fora; do grupo, só a linha, sem lista de anúncios). Nenhuma variável nova (`PROMOCOES_AVISO_DIAS` vale também para o prazo de adesão) e nenhuma escrita nova no ML.
>
> **v46 (2026-11-05):** acompanhamento de promoções, só leitura. Cada varredura de promoções grava uma "foto" por anúncio no SQLite (`promocoes_fotos`, retenção `PROMOCOES_FOTOS_RETENCAO_DIAS`, padrão 180) e o bloco **"Vencendo / sem promoção"** no topo da aba Promoções mostra: **termina em breve** (ativa com fim em até `PROMOCOES_AVISO_DIAS`, padrão 3; "termina hoje" no dia; "coberta" em cinza quando há programada começando até 2h depois do fim, e a folga aparece quando é maior), **ficou sem promoção** (tinha ativa/programada e não tem mais; sai ao voltar a ter promoção ou após `PROMOCOES_SEM_PROMO_DIAS`, padrão 14; pausado/finalizado não entra) e **sem data informada** (ativa sem fim, só no painel). Varredura truncada ou anúncio com erro gera foto inválida e não entra na comparação. Datas em horário de Brasília. Rotas: `GET /api/promocoes/acompanhamento`, `GET /debug/promocoes/fotos/:itemId`. Ferramenta `promocoes_vencendo` para o Gerente (somente leitura, `resumoEmTexto` pronto). Nenhuma escrita nova no ML.
>
> **v45 (2026-11-05):** "Participar" volta para a relâmpago co-participada (SMART_LIGHTNING), agora com o estoque reservado e formatos alternativos tentados em ordem só enquanto o ML responder 400 (todas as tentativas vão pro histórico). Anúncio com envio por conta do comprador não desconta frete. `/debug/promocoes` traz a tarifa em cada preço proposto, com e sem os dados de envio.
>
> **v44 (2026-11-05):** "vs. hoje" compara com o que o vendedor já recebe na promoção ativa (incluindo a parte do ML), e proposta com preço acima do atual aparece como "não muda" (o ML aplica o menor preço; ex.: OUTUBRO a 2.754,05 com a ativa a 1.733 não dá +847). A aba abre no filtro "ML banca parte", com a ativa do anúncio ao lado para comparar.
>
> **v43 (2026-11-05):** a parte que o ML banca aparece como aproximada (~): `meli_percentage` vem com 1 casa (5,4% vs 5,437% real) e o detalhe em `/seller-promotions/{candidates,offers}/{id}` não traz valor em reais (conferido no MLB3827163247).
>
> **v42 (2026-11-05):** a relâmpago comum (LIGHTNING) candidata some quando o anúncio tem a co-participada (SMART_LIGHTNING) como proposta, como na tela do ML. preço proposto das candidatas igual ao da tela do ML: campanha/relâmpago/oferta do dia = teto da faixa sem passar do preço de hoje; campanha própria = teto da faixa (o % da campanha). O `suggested_discounted_price` da API não é o que a tela mostra (MLB3827163247: 11.11 a 203,69, não 173,69; OUTUBRO a 284,99, não 209,99).
>
> **v41 (2026-11-04):** relâmpago co-participada (SMART_LIGHTNING) sai da adesão pelo painel: a doc do ML não documenta, e o corpo de SMART voltou 400 "Invalid request." no MLB5332741758. Adere-se pela tela do ML.
>
> **v40 (2026-11-04):** recusa do ML ao aderir volta com 200 + `ok:false` (com 502 o proxy apagava o motivo) e `/debug/promocoes-adesoes?key=` mostra a resposta crua. o "você recebe" da aba Promoções passa a usar o frete grátis que o ML cobra naquele preço (`/users/{id}/shipping_options/free?item_id=&item_price=`), em vez do frete médio de 30 dias. No MLB5332741758 bate com a tela: 172,69 − tarifa 20,72 − frete 21,75 = 130,22, e a 237,49 o frete sobe para 25,45 (183,54). A parte que o ML banca continua vindo de `meli_percentage`, que pode diferir alguns reais da tela (relâmpago: API 3,1% = 7,75, tela 10,25).
>
> **v39 (2026-11-04):** "Participar" na aba Promoções simula e adere ali mesmo (antes abria o ml-actions). É a única escrita no ML deste serviço: exige `PROMOCOES_ENABLED=true`, simulação (token de 30 min) e confirmação; histórico em `data/promocoes-adesoes.json`. O Gerente não alcança essas rotas (só chama `/api/assistente/ferramenta/*`). Inclui campanha própria (SELLER_CAMPAIGN). `/debug/promocoes/:itemId` passa a trazer `custosDaVenda` (tarifa e frete grátis no preço de hoje e no cheio) para acertar o "você recebe".
>
> **v64 (2026-12-03):** adesão automática na aba Promoções, com duas chaves independentes: **Simulação** (anota o que aderiria e calcula quanto teria ganhado: vendas reais do anúncio na janela da promoção × ganho por venda) e **Aderir sozinho** (adere de verdade, pelo mesmo caminho do Participar, depois de cada varredura). Regra padrão: só adere quando rende ≥ R$ 0,50 a mais por venda que hoje; nunca o que dá prejuízo, não muda o preço, anúncio pausado ou com promoção programada; uma por anúncio; teto por rodada. Estado em `data/promocoes-auto.json`; rotas `/api/promocoes/auto` (GET/POST), `/rodar`, `/zerar-simulacao`. Aderir sozinho continua exigindo `PROMOCOES_ENABLED=true`.
>
> **v38 (2026-11-04):** a aba Promoções passa a bater com a tela do ML, conferido no MLB3752079801.
> Mostra **Ativa** (a que define o preço; o `sale_price` traz `campaign_id` = id da promoção e
> `promotion_id` = `ref_id` da oferta), **Programada** (status `pending`) e **Nova proposta**. A
> campanha própria sem adesão (ex.: "OUTUBRO 2026") volta a aparecer. Candidatas do ML
> (campanha, relâmpago, oferta do dia) não propõem preço acima do de hoje: o preço que a tela do
> ML sugere não vem na API. A aba abre em "Todas".

> **v37 (2026-11-03):** botão **Participar** em cada proposta da aba Promoções. Ele abre o
> ml-actions (v21+) já na simulação da adesão. Este serviço continua só lendo. O link do ml-actions
> passou a ser `https://actions.mcs.ind.br/`.

> **v36 (2026-11-03):** promoções ajustadas com a resposta real do ML. "Hoje" passa a ser o preço
> de venda atual (`/items/{id}/sale_price`, com a promoção ativa) e não o preço cheio. Ofertas que
> o ML cria prontas (SMART, PRICE_MATCHING, SMART_LIGHTNING) contam como proposta enquanto não
> definem o preço, igual à tela. Candidatos usam o preço sugerido, e o convite genérico de
> "desconto próprio" deixa de aparecer como proposta. Nova aba **Promoções** no painel: propostas
> agrupadas por anúncio, com o preço de hoje, a parte que o ML banca, o "você recebe" e a diferença
> por venda. Tem filtros de relâmpago, ML banca, novas (24h) e já participando, e um botão "Varrer agora".

> **v35 (2026-11-03):** **propostas de promoção do ML** (as mesmas da tela
> `/anuncios/lista/promos`: oferta relâmpago, campanhas como 11.11, co-participação em que o ML
> banca parte do desconto). Varredura a cada 6h (`PROMOCOES_SCAN_INTERVAL_HOURS`) via
> `/seller-promotions/items/{id}?app_version=v2`, com estimativa de "você recebe" por venda
> (preço + parte do ML − tarifa pela tabela do ML − frete médio de 30 dias) comparada ao preço
> de hoje. Ferramenta `promocoes_do_ml` para o Gerente; `GET /api/promocoes`,
> `POST /api/promocoes/refresh` e `GET /debug/promocoes/:itemId` (JSON cru, para conferir com a
> tela). Somente leitura: não adere a nada. Se o ML responder 403, ligue a permissão de
> promoções no aplicativo do ML (DevCenter) e refaça o login em `/oauth/ml/login`.

> **v34 (2026-09-24):** novas rotas `GET /api/assistente/ferramentas` e
> `POST /api/assistente/ferramenta/:nome`, usadas pelo **mcs-gerente** (bot do Telegram em serviço
> próprio, que consulta os três sistemas da MCS). Somente leitura, protegidas pelo `x-api-key`.
> O bot do Telegram continua funcionando aqui nesta versão, como plano de volta durante a troca
> de webhook; sai numa versão seguinte, depois que o Gerente estiver estável.

Serviço **separado** de análises de mercado do Mercado Livre, para rodar ao lado do
`tiny-pedidos-nf` (que continua cuidando só da emissão de nota). Assim você atualiza e
experimenta aqui sem nunca reiniciar/arriscar o serviço que emite as NFs.

Primeira análise incluída: **Catálogo / Buy Box** — varre seus anúncios de catálogo e mostra,
para cada um, se você está ganhando/empatado/perdendo a página do produto e qual o preço
sugerido pelo Mercado Livre para reassumir o Buy Box (`price_to_win`).

## 1. Criar um aplicativo PRÓPRIO no Mercado Livre

Este serviço usa um aplicativo do ML **separado** do `tiny-pedidos-nf` (o ML trabalha com ~1
token por usuário+app; usar o mesmo app dos dois derrubaria um o login do outro).

1. Em https://developers.mercadolivre.com.br/ crie um **novo aplicativo**.
2. Em "URI de redirect", cadastre a URL pública deste serviço + `/oauth/ml/callback`
   (ex: `https://SEU-DOMINIO-ANALYTICS/oauth/ml/callback`).
3. Copie o **Client ID** e o **Client Secret**.

## 2. Configurar

```bash
cp .env.example .env
```

Preencha `ML_CLIENT_ID`, `ML_CLIENT_SECRET` e `ML_REDIRECT_URI` (igual ao cadastrado no app).
Se quiser proteger as rotas `/api/*`, defina `SERVICE_API_KEY`.

## 3. Rodar localmente

```bash
npm install
npm run dev
```

Abra `http://localhost:3010`, clique em **Conectar ao Mercado Livre** e autorize (só uma vez;
o token é renovado sozinho depois).

## 4. Deploy (Docker / EasyPanel)

O `push` na branch `main` builda e publica a imagem em
`ghcr.io/SEU-USUARIO/tiny-analytics:latest` (workflow em `.github/workflows`).

No EasyPanel, crie um **novo serviço** (pode ser no mesmo projeto do `tiny-pedidos-nf`)
apontando para essa imagem, com:

- Variáveis: `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI` (URL pública deste serviço),
  `SERVICE_API_KEY` (opcional), `PORT=3010`.
- Um volume próprio em `/app/data` (guarda o token do ML e o cache da análise).
- Um domínio próprio.

Depois do deploy, acesse a URL do serviço e conecte ao Mercado Livre uma vez.

## Endpoints

- `GET /health` — status, versão e `mlAuthenticated`.
- `GET /oauth/ml/login` — inicia o login no Mercado Livre.
- `GET /api/catalog/competition` — resultado da análise (`?refresh=1` força revarredura).
- `POST /api/catalog/refresh` — dispara a varredura em background.
- `GET /api/conversion` — conversão por anúncio (visitas × vendas).
- `GET /api/questions/pending` — perguntas sem resposta.
- `GET /api/ratings` — diagnóstico de nota por anúncio (`?refresh=1` força revarredura).
- `POST /api/ratings/refresh` — dispara a varredura de notas em background.
- `GET /debug/catalog/:itemId` — JSON cru do ML para um anúncio (diagnóstico manual).

## Diagnóstico de nota / candidatos a recriação

Anúncios com nota baixa performam pior, e a saída óbvia é recriar o anúncio para zerar a
pontuação. Só que isso **só funciona quando as opiniões pertencem ao anúncio (MLB)**. Se o
anúncio é de catálogo — ou é da lista geral mas o ML o sincronizou com um produto de catálogo —
as opiniões pertencem ao **produto** e são compartilhadas com os concorrentes: o anúncio novo
nasce com as mesmas estrelas e você só perdeu histórico de vendas e posicionamento.

`GET /api/ratings` varre **todos** os anúncios ativos (não só os de catálogo), lê a nota pelo id
do anúncio **e** pelo id do produto de catálogo, e compara. Nota e total idênticos = a opinião
vem do produto. Cada anúncio recebe um veredito:

| Veredito | Significado |
|---|---|
| `recriavel` | Nota abaixo do limite e a opinião mora no MLB — recriar zera. |
| `preso_ao_catalogo` | Nota abaixo do limite, mas a opinião é do produto — recriar não adianta. |
| `indefinido` | Nota baixa, mas faltou a nota do produto para comparar. |
| `poucas_opinioes` | Nota baixa com menos opiniões que o mínimo — tende a se diluir sozinha. |
| `nota_ok` / `sem_opinioes` / `sem_dados` | Sem ação. |

O campo `apiDeAvaliacoesDisponivel` vem `false` quando **nenhum** anúncio devolveu nota — sinal
de que o aplicativo do ML deste serviço não tem acesso ao recurso de opiniões. Nesse caso o
painel avisa em vez de mostrar uma lista vazia enganosa.

Esta análise é **somente leitura**: não altera nada no Mercado Livre.

## Ajustes

- `CATALOG_SCAN_MAX_ITEMS` (padrão 500) — teto de anúncios por varredura.
- `CATALOG_SCAN_INTERVAL_HOURS` (padrão 6) — frequência da varredura em background.
- `CONVERSION_MAX_ITEMS` (padrão 500) — teto da varredura de conversão.
- `RATINGS_SCAN_MAX_ITEMS` (padrão 500) — teto da varredura de notas.
- `RATINGS_SCAN_INTERVAL_HOURS` (padrão 12) — frequência da varredura de notas.
- `RATINGS_MIN_SCORE` (padrão 4.5) — abaixo disso o anúncio vira candidato.
- `RATINGS_MIN_REVIEWS` (padrão 3) — mínimo de opiniões para levar a nota a sério.

## Testes

```bash
npm test
```
