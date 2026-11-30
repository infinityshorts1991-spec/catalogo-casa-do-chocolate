# **AUTONMAX Storefront vNext — 02\. Motor Transacional de Checkout, Pagamentos Híbridos, Trava Atômica (Elos 1–3) & Continuidade WhatsApp**

**Versão:** 1.0 (Especificação Oficial de Fusão)  
**Camadas Cobertas:** Camada 2 (core/domain/), Camada 3 (core/ai/, core/prompts/) e Camada 4 (core/messaging/ — apenas enriquecimento de metadados de sessão)  
Dependência Direta: Doc 01 (Migration `005_storefront_and_checkout.js` e Repositórios)

---

# **1\. Filosofia de Integridade: Zero Matemática no LLM, 100% Determinismo no SQLite**

Na fusão do AUTONMAX vNext com a vitrine aberta, o cliente nunca precisa se cadastrar no site. Toda a rastreabilidade do pedido começa quando a mensagem chega ao WhatsApp da loja. Para garantir precisão financeira de nível bancário sem alucinação e sem quebrar a naturalidade da conversa, o motor opera sob três leis rígidas:

1. **Preço vindo no texto do WhatsApp é sempre descartado:** Mesmo que um cliente edite manualmente o texto do `wa.me` alterando `R$ 80,00` para `R$ 8,00`, o domínio resolve cada item pelo `item_id` ou `short_code` (`[#P01]`) e calcula o subtotal exclusivamente a partir de `effective_price_cents` no SQLite.  
2. **Nenhum cálculo financeiro ocorre no LLM:** Totais, parcelas de crédito, divisão de pagamento híbrido e troco em dinheiro são calculados em centavos inteiros por `core/domain/PaymentCalculator.js` e devolvidos via retorno de tool.  
3. **Commit só existe com checkout completo:** No fluxo conversacional do WhatsApp (`strictCheckout: true`), o `OrderService` recusa o `COMMIT` caso falte entrega/retirada, endereço (se entrega), forma de pagamento, parcelas (se crédito) ou troco (se dinheiro), devolvendo a lista exata de pendências ao LLM **no mesmo turno** para que ele pergunte imediatamente ao cliente.

---

# **2\. Matemática Financeira Determinística (`core/domain/PaymentCalculator.js`)**

Novo módulo puro de domínio (sem SQL, sem HTTP, 100% testável unitariamente) responsável por validar e calcular qualquer forma de pagamento suportada pelo sistema.

## **2.1 Métodos Aceitos & Modelo Canônico payment\_splits**

Cada pedido possui um array payment\_splits com 1 ou mais entradas (suportando pagamento simples e híbrido de forma unificada):

```
[
  {
    "method": "CASH",
    "amount_cents": 5000,
    "cash_tendered_cents": 10000
  },
  {
    "method": "CREDIT_CARD",
    "amount_cents": 5000,
    "installments": 2
  }
]
```

| Método (method) | Campos Obrigatórios | Regras de Validação Determinística |
| :---- | :---- | :---- |
| `CASH` | `amount_cents (> 0); needs_change (boolean) e, se needs_change === true, cash_tendered_cents (inteiro > 0)` | No máximo **1** split `CASH` por pedido. Se `needs_change === false`, `cash_tendered_cents = amount_cents` e `change_due_cents = 0`. Se `needs_change === true`, exige `cash_tendered_cents >= amount_cents`; caso contrário lança `DomainError('INSUFFICIENT_CASH_FOR_TOTAL', ..., 400)`. Troco: `change_due_cents = cash_tendered_cents - amount_cents`. |
| `PIX` | `amount_cents (> 0)` | Não aceita `installments` nem `cash_tendered_cents`. Quando presente no pedido, o recibo determinístico injeta automaticamente `storefront_configs.pix_key` (se cadastrada). |
| `DEBIT_CARD` | `amount_cents (> 0)` | `installments` fixo em `1` (ou omitido). |
| `CREDIT_CARD` | `amount_cents (> 0), installments (inteiro >= 1)` | Valida `installments <= storefront_configs.max_credit_installments` (padrão `1`). Se exceder, lança `DomainError('INSTALLMENTS_EXCEED_LIMIT', ..., 400)` com `details: { requested, maxAllowed }`. Calcula `installment_value_cents = Math.floor(amount_cents / installments)` e `first_installment_cents = amount_cents - installment_value_cents * (installments - 1)` (garantindo soma exata ao centavo). |

## **2.2 Regras para Pagamento Híbrido (Dinheiro \+ Cartão)**

* Permite combinar `CASH` \+ `DEBIT_CARD` ou `CASH` \+ `CREDIT_CARD` (com parcelas sobre a fatia do cartão) — e, por ser baseado em splits, suporta também `PIX` \+ `CASH` ou `PIX` \+ `CARD` sem código especial.  
* **Invariante de Fechamento Exato:**

```
const sumSplitsCents = splits.reduce((acc, s) => acc + s.amount_cents, 0);
if (sumSplitsCents !== totalCents) {
  throw new DomainError('PAYMENT_SUM_MISMATCH', 'A soma dos pagamentos não corresponde ao total do pedido.', {
    totalCents,
    sumSplitsCents,
    diffCents: totalCents - sumSplitsCents,
  }, 400);
}
```

* **Atalho Ergonômico de Entrada no Híbrido:** Se o cliente disser *"Quero passar R\$ 40 no débito e o resto em dinheiro com nota de R\$ 100"* e o LLM enviar o primeiro split com `amount_cents: 4000` e o segundo split (`CASH`) com `amount_cents: 'REMAINDER'` (ou `null` quando há exatamente 1 split sem valor), `PaymentCalculator.normalizeSplits()` calcula automaticamente `remainder = totalCents - knownSum` (exigindo `remainder > 0`), zerando o risco de o LLM errar a subtração do saldo restante.  
* **Retorno de `PaymentCalculator.compute(totalCents, rawSplits, config)`:**

```
{
  "splits": [
    { "method": "DEBIT_CARD", "amount_cents": 4000, "installments": 1 },
    { "method": "CASH", "amount_cents": 6000, "needs_change": true, "cash_tendered_cents": 10000, "change_due_cents": 4000 }
  ],
  "paymentMethodSummary": "HYBRID: DEBIT_CARD (R$ 40,00) + CASH (R$ 60,00, troco para R$ 100,00 -> levar R$ 40,00)",
  "paymentMethodCode": "HYBRID",
  "cashTenderedCents": 10000,
  "changeDueCents": 4000,
  "allowedWhitelistCents": [4000, 6000, 10000, 10000],
  "hasPix": false
}
```

`allowedWhitelistCents` agrega todos os valores monetários legitimamente derivados (`amount_cents`, `installment_value_cents`, `first_installment_cents`, `cash_tendered_cents`, `change_due_cents`, `totalCents`) para alimentar diretamente o Elo 3 (`AtomicOutputGuard`).

---

# **3\. Evolução de `OrderService.js` (Elo 2\) & Retrocompatibilidade com a Baseline**

## **3.1 Portão Determinístico `MISSING_CHECKOUT_FIELDS`**

Para preservar **100% dos 72 testes existentes** (que chamam OrderService.createOrder no contrato simples da Baseline sem deliveryType nem paymentSplits) e ao mesmo tempo impor obrigatoriedade absoluta no atendimento real do WhatsApp:

* `OrderService.createOrder(params)` aceita `strictCheckout = false` por default, enquanto **`AgentEngine` sempre invoca com `strictCheckout: true`** (e a rota REST `POST /orders` aceita ambos, validando `paymentSplits` sempre que fornecido).  
* Quando `strictCheckout === true`, antes de abrir o commit definitivo, `OrderService` coleta **todas** as pendências de uma única vez (nunca falha apenas no primeiro campo — devolve a lista completa para o MAX perguntar tudo em 1 único turno\!):  
  1. `delivery_type` ausente ou inválido (fora de `'DELIVERY'` / `'PICKUP'`) \-\> adiciona `'delivery_type'` em `missing`.  
  2. `delivery_type === 'DELIVERY'` e `address` ausente ou muito curto (\< 8 chars ou sem número/referência mínima) \-\> adiciona `'address'` em `missing`.  
  3. `payment_splits` vazio (e `payment_method` legado ausente) \-\> adiciona `'payment_method'` em `missing`.  
  4. Existe split `CASH` sem definição explícita de `needs_change` (`typeof split.needs_change !== 'boolean'` e `cash_tendered_cents == null`) \-\> adiciona `'cash_change'` em `missing`.  
  5. Existe split `CASH` com `needs_change === true` mas `cash_tendered_cents == null` \-\> adiciona `'cash_tendered_amount'` em `missing`.  
  6. Existe split `CREDIT_CARD` sem `installments` quando `max_credit_installments > 1` \-\> adiciona `'credit_installments'` em `missing`.  
* Se `missing.length > 0`, lança `DomainError('MISSING_CHECKOUT_FIELDS', ..., { missing, maxCreditInstallments, totalCents, itemsSnapshot, allowedWhitelistCents }, 400)`.  
  * **Detalhe crucial:** mesmo na recusa de `MISSING_CHECKOUT_FIELDS`, o erro devolve `totalCents` e `allowedWhitelistCents` calculados direto do SQLite. Assim, o MAX já pode informar o total real atualizado enquanto pergunta os dados faltantes **sem disparar `PRICE_HALLUCINATION` no Elo 3**.

## **3.2 Preço Promocional Autorizativo & Bloqueio de `manual_sold_out`**

* Em `OrderService.createOrder` e na nova operação de leitura pura `OrderService.quoteOrder({ partnerId, items, paymentSplits })`:  
  * Resolve cada item por `item_id` ou fallback `short_code` (`CatalogRepository.findByShortCode`).  
  * Exige `active === 1` (`409 CATALOG_INACTIVE`), `item_type === 'PRODUCT'` (`400 INVALID_ITEM_TYPE`) e `manual_sold_out !== 1` (`409 ITEM_SOLD_OUT`).  
  * Calcula `unitCents = item.effective_price_cents` (`promo_price_cents` se válida e menor que `price_cents`, senão `price_cents`).  
  * Na transação `BEGIN IMMEDIATE`, `subtotal_cents = authoritativeTotalCents`, `delivery_fee_cents = 0`, `total_cents = subtotal_cents + delivery_fee_cents`.  
  * Consulta `StoreHoursService.evaluateNow(partner, storefrontConfig)` para gravar `after_hours_flag` (`0` ou `1`) e `next_open_label` no registro do pedido (sem bloquear o commit — atendimento 24h\!).  
  * Após o `COMMIT`, aciona `onStockMutated(partnerId)` para invalidar o cache `ETag` da vitrine pública instantaneamente.

## **3.3 Novo Serviço: `core/domain/StoreHoursService.js`**

Unifica a interpretação de horário entre **Vitrine Pública**, **MAX 1:1** e **Agendamentos (`BookingService`)**, usando nowSP() de RegionalNormalizer.js (America/Sao\_Paulo):

* **Prioridade de avaliação:**  
  1. Se `storefrontConfig.manual_closed_override === 1`: retorna `{ isOpen: false, reason: 'MANUAL_OVERRIDE', manualReason: storefrontConfig.manual_closed_reason || null, nextOpenLabel, warningText }`.  
  2. Avalia `partner.working_hours`: suporta formato estruturado `{ weekly: [{ dayOfWeek: 0..6, open: "HH:MM", close: "HH:MM" }] }` e formato legado `{ days, startTime, endTime }`.  
  3. Se o horário atual (`America/Sao_Paulo`) está dentro da janela do dia \-\> `{ isOpen: true, reason: 'OPEN', closesAt: window.end, nextOpenLabel: null, warningText: null }`.  
  4. Se fora do horário (antes de abrir, após fechar ou dia fechado), varre os próximos 7 dias via `addDays` e `resolveWorkingWindow` para encontrar exatamente o próximo dia/horário de abertura (ex.: `"amanhã (segunda-feira) a partir das 09:00"` ou `"hoje a partir das 09:00"`).  
  5. Monta `warningText` padronizado: `"Nossa loja física está fechada no momento. Seu pedido foi registrado normalmente e será atendido pela nossa equipe a partir de <nextOpenLabel>."`  
* **Invariante 24h:** `StoreHoursService` **nunca** impede o `AgentEngine`, `OrderService` nem a vitrine de operar; ele apenas informa status visual e anexa o aviso determinístico.

---

# **4\. Evolução do Motor Agêntico (`AgentEngine.js`), PromptPin & Elo 3 (`AtomicOutputGuard.js`)**

## **4.1 Intocabilidade do `PromptPin` (`pme_base.v1.md`)**

* `core/prompts/pme_base.v1.md` **não sofre 1 byte de alteração** (`SHA-256 = f63c0d56c7f136c0d2f311383d12d67fdfb5f8cb86e3e3287e9b5f85df2ed00a`).  
* Nenhum texto injetado no contexto dinâmico pode conter os 9 `FORBIDDEN_PATTERNS` de `PromptPin.js` (nunca usar "Pix Atômico", "Finanças/Pix", "Logística / Entrega", "gerar cobrança Pix da plataforma", etc.). Usar sempre termos limpos: **"Entrega ou Retirada na loja"**, **"Chave Pix do estabelecimento"**, **"Vitrine Online Oficial"**.

## **4.2 Blocos Dinâmicos Adicionados em `AgentEngine.buildContext()`**

Mantendo rigorosamente intactos `[ESTABELECIMENTO]` (`Nome: ...` exigido por `layer7`), `[CALENDÁRIO OFICIAL EM TEMPO REAL — America/Sao_Paulo]` (`layer3`) e `[CATÁLOGO OFICIAL]`:

1. **Injeção do Link Oficial da Vitrine (dentro de `[CATÁLOGO OFICIAL]` quando `storefrontConfig.published === 1`):**  
   * Informa a URL oficial `https://<PUBLIC_BASE_URL>/loja/<slug>` (enquadrada sob a regra \#1 do `pme_base.v1.md`: link oficial do catálogo).  
   * Instrui o MAX: em conversas diretas (`WHATSAPP_DIRECT`), quando o cliente quiser ver opções/fotos/preços ou montar um pedido com vários itens, envie o link oficial da vitrine informando que ele pode escolher os produtos por lá e retornar à conversa apenas para finalizar.  
   * Lista cada item do catálogo com o código curto para resolução inequívoca:  
     * Sem promoção (preservando a linha literal testada em `layer2` quando `short_code` não é exigido na função legada `CatalogService.formatContextLine`): `CatalogService.formatContextLine(item)` permanece literal `[id] Nome — R$ XX,XX (TYPE)` para passar no teste unitário `layer2_domain.test.js`; o `AgentEngine` usa um helper dedicado `CatalogService.formatAgentCatalogLine(item)` que acrescenta `[#short_code]`, preço promocional ativo (se houver) e status `[ESGOTADO]` (se `is_sold_out`).  
2. **Bloco `[REGRAS DE CHECKOUT & PAGAMENTO]` (injetado quando há `PRODUCT` no catálogo):**  
   * Informa as formas de pagamento aceitas (Dinheiro com troco, Pix, Cartão de Débito, Cartão de Crédito em até `max_credit_installments`x e pagamento híbrido Dinheiro \+ Cartão).  
   * Instrui explicitamente: **sempre** chamar `quote_order` ao receber um carrinho/lista de produtos para obter o total oficial do banco; **antes** de chamar `create_order` com `confirmed: true`, coletar: (1) Entrega ou Retirada na loja física, (2) Endereço completo (rua, número, bairro) se for entrega, (3) Forma de pagamento (se crédito \>1x perguntar parcelas; se dinheiro ou híbrido com dinheiro perguntar se precisa de troco e para qual valor); **nunca** calcular taxa de entrega (informar que a entrega é combinada à parte com a loja se perguntado).  
3. **Bloco `[CONTEXTO DE ORIGEM DA CONVERSA]` (Detecção Determinística via `messages`):**  
   * Antes de gravar a nova mensagem `INBOUND`, `AgentEngine` inspeciona:  
     * `isStorefrontPayload`: regex determinística detectando estrutura de pedido vinda da vitrine (ex.: padrão de itens com `[#P\d+]` ou `[#S\d+]` ou cabeçalho `*Novo Pedido — ...*`).  
     * `hasRecentDirectHistory`: consulta se `rawHistory` (já carregado de `conversationRepository.getRecentMessages`, janela das últimas 24h) já contém mensagens anteriores daquela conversa.  
   * **Classificação exata da origem (`detectedOrigin`):**  
     * `isStorefrontPayload && !hasRecentDirectHistory` \-\> `'STOREFRONT_DIRECT'` (cliente veio direto da vitrine/Instagram).  
     * `isStorefrontPayload && hasRecentDirectHistory` \-\> `'WHATSAPP_ASSISTED_STOREFRONT'` (cliente já estava em conversa direta 1:1, acessou a vitrine e voltou para finalizar — injeta instrução: *"O cliente já está em atendimento ativo com você nesta conversa e retornou da vitrine com o carrinho pronto; não faça saudação inicial repetida, confirme os itens via `quote_order` e siga direto para coletar entrega/pagamento"*).  
     * `!isStorefrontPayload` \-\> `'WHATSAPP_DIRECT'`.  
   * A `detectedOrigin` é persistida em `customers.facts_json.last_order_origin` (para sobreviver aos turnos seguintes de coleta de endereço/pagamento até o `create_order` final\!) e gravada em `orders.origin` no `COMMIT`.

## **4.3 Nova Tool `quote_order` & Extensão da Tool `create_order`**

1. **Nova tool `quote_order` (leitura pura, sem commit, sem exigir `confirmed`):**  
   * Parâmetros: `items: [{ item_id | short_code, qty }]`, `payment_splits?: [...]`.  
   * Executa `OrderService.quoteOrder` e retorna: itens resolvidos com preços autorizativos (ignorando qualquer preço adulterado do texto do cliente), `total_cents`, avisos de alteração de preço/item esgotado, prévia de parcelas/troco (se `payment_splits` informado) e `allowedWhitelistCents`.  
2. **Extensão da tool `create_order`:**  
   * Novos parâmetros opcionais no schema (mantendo `required: ['items', 'client_name', 'confirmed']` e a descrição contendo `SOMENTE após o cliente confirmar explicitamente` exigida pelo teste `layer3_agent.test.js`):  
     * `items[*]` passa a aceitar `item_id` ou `short_code`;  
     * `delivery_type`: enum `['DELIVERY', 'PICKUP']`;  
     * `address`: string;  
     * `payment_splits`: array de `{ method, amount_cents, installments?, needs_change?, cash_tendered_cents? }`;  
     * `notes`: string (observação do cliente vinda do carrinho ou da conversa).  
3. **Garantia de Pergunta no Mesmo Turno sob Recusa (`MISSING_CHECKOUT_FIELDS`):**  
   * Quando `create_order` falha com `MISSING_CHECKOUT_FIELDS`, `INSUFFICIENT_CASH_FOR_TOTAL` ou `INSTALLMENTS_EXCEED_LIMIT`:  
     * O resultado JSON estruturado (`{ ok: false, code, error, details }`) volta ao LLM como mensagem `role: 'tool'` na mesma rodada.  
     * O limite de iterações de tool do `AgentEngine` ganha 1 slot de recuperação quando a recusa ocorre na última iteração (ou aciona um **gerador determinístico de pergunta em PT-BR** `_buildMissingCheckoutFallback(missing, details)` caso o LLM esgote o loop ou retorne vazio).  
     * Resultado garantido: **100% das recusas de commit produzem pergunta clara ao cliente no mesmo turno**, listando exatamente o que faltou (entrega/retirada, endereço, pagamento, parcelas ou troco).

## **4.4 Evolução do Elo 3 (`AtomicOutputGuard.js`)**

1. **Whitelist Dinâmica de Preços (`collectAllowedCents`):**  
   * Além de `catalogItems[*].price_cents`, passa a incluir:  
     * `catalogItems[*].promo_price_cents` e `catalogItems[*].effective_price_cents`;  
     * Todo `res.allowedWhitelistCents[]` retornado por `quote_order`, `create_order` (sucesso ou recusa `MISSING_CHECKOUT_FIELDS`) e `get_item_spec`;  
     * `order.subtotal_cents`, `order.total_cents`, `order.cash_tendered_cents`, `order.change_due_cents` e, em `order.payment_splits[]`, `amount_cents`, `installment_value_cents`, `first_installment_cents`, `cash_tendered_cents` e `change_due_cents`.  
   * Mantém `guard.latencyMs < 50` (execução \< 2 ms, zero chamadas extras de rede).  
2. **Recibo Determinístico Oficial Expandido (`formatDeterministicReceipt`):**  
   Quando `create_order` faz `COMMIT` no SQLite, o código gera e anexa automaticamente o bloco determinístico:

```
[COMPROVANTE OFICIAL DE PEDIDO]
Código: <o.id>
Cliente: <o.client_name>
Origem: <Vitrine Online | WhatsApp (via Vitrine) | WhatsApp Direto>
Itens:
- <qty>x <name> (R$ XX,XX) = R$ YY,YY
Subtotal dos Produtos: R$ ZZ,ZZ
Total: R$ ZZ,ZZ
Modalidade: <Entrega | Retirada na loja>
Endereço: <o.address>                      [somente se DELIVERY]
Taxa de entrega: A combinar com a loja     [somente se DELIVERY]
Pagamento: <descrição exata dos splits / parcelas / híbrido>
Troco: Para R$ AA,AA -> levar R$ BB,BB     [somente se CASH com troco > 0]
Chave Pix da loja: <pix_key> (<tipo>)      [somente se houver split PIX e pix_key cadastrada]
Observações: <o.notes>                     [somente se preenchido]
Status: CONFIRMED
Aviso de Horário: Nossa loja física está fechada no momento. Seu pedido foi registrado e será atendido pela equipe a partir de <o.next_open_label>.  [somente se after_hours_flag === 1]
```

* Nota de segurança: o recibo mantém as linhas `Código:`, `Cliente:`, `Itens:`, `Total:` e `Status:` exatamente no formato validado pelos testes de `layer3_agent.test.js`, apenas acrescentando as novas linhas quando presentes.  
* Se houver troco em dinheiro em pedido de entrega, adiciona a nota: `*(Troco calculado sobre o valor dos produtos; eventual taxa de entrega é combinada à parte).*`

---

# **5\. `BookingService.js` (Suporte a `SERVICE` na Vitrine) & `PdfService.js` (ASCII Puro)**

## **5.1 Serviços (`SERVICE`) Vindos da Vitrine Pública**

* Quando um parceiro cadastra serviços, a vitrine exibe cada serviço com selo de duração e CTA direto `Agendar pelo WhatsApp` (sem carrinho de produtos), enviando mensagem formatada com `[#S01]` (ex.: `Olá! Vi o serviço Corte Degradê [#S01] (45 min) na vitrine e gostaria de ver os horários disponíveis para agendar.`).  
* No WhatsApp, o `AgentEngine` identifica o `short_code` `S01` (`item_type === 'SERVICE'`), aciona normalmente `check_available_slots` \+ `book_service` (Elo 1 intacto — impossível misturar `SERVICE` em `create_order`), e aplica `effective_price_cents` (`promo_price_cents` se válida).

## **5.2 Evolução de `PdfService.js` (Restrição Estrita ASCII `0x20`–`0x7E`)**

Como o motor PDF 1.4 nativo converte qualquer caractere fora da faixa ASCII (incluindo emojis) em `?`:

* **`buildOrdersPdf` (`PEDIDOS_DIARIOS`):** imprime cada pedido em bloco multi-linha legível (respeitando `MAX_LINE_WIDTH = 85` chars sem emojis):  
  * Linha 1: `#<id8> | <client_name> | <customer_phone> | <Total> | <status> | <originLabel>`  
  * Linha 2: `Itens: <qty>x <name>, ...`  
  * Linha 3: `Modalidade: <Entrega/Retirada> | Pagamento: <resumo splits/parcelas/troco>`  
  * Linha 4 (condicional): `Endereco: <address>` / `Obs: <notes>` / `Fora do horario: <next_open_label>`  
* **`buildReceiptPdf` (`RECIBO_PEDIDO`):** inclui todos os mesmos campos (telefone, modalidade, endereço, splits/parcelas/troco, chave Pix se aplicável, observações e aviso de horário) em ASCII limpo.

---

# **6\. Enriquecimento Cirúrgico na Camada 4 (`SessionManager.js`)**

Única alteração necessária na Camada 4 para suportar o auto-preenchimento do WhatsApp da vitrine:

* Em `SessionManager.listSessionsWithStatus()` (`core/messaging/SessionManager.js`), incluir `phoneNumber: diag?.phoneNumber || null` (obtido de `this.channelAdapter.getSessionDiagnostics(sessionKey)`) mantendo `jid` **fora** do retorno público.  
* Novo método auxiliar `SessionManager.getConnectedPhoneForPartner(partnerId)` que retorna o `phoneNumber` da primeira sessão com `status === 'CONNECTED'` daquele parceiro (ou `null` se nenhuma estiver conectada), consumido pelo `StorefrontService` na resolução automática do destino `wa.me`.

