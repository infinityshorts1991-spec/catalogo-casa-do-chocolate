# AUTONMAX vNext — 06. Motor Caça-Leads Inteligente, Triagem Hiper-Restrita, Filas D+1 & Blindagem Baileys

**Versão:** 1.1  
**Escopo:** Isolamento soberano de mensagens diretas 1:1, blindagem de grupos no Baileys (512 MB RAM), funil hiper-restrito em 3 estágios, chave dupla (`AUTO` | `APPROVAL`), rollover D+1 configurável por PME e encadeamento com o `AgentEngine`.

---

## 0. Regra Soberana — Zero Restrição em Mensagens Diretas (1:1) Recebidas no PME

Nenhuma regra da Governança de Grupos ou do Caça-Leads pode interferir, atrasar, limitar ou bloquear mensagens diretas (`!remoteJid.endsWith('@g.us')`) recebidas no número WhatsApp ativo do PME.

### Bifurcação Física na Entrada da Camada 4
- **Se `remoteJid.endsWith('@g.us')`:** encaminha exclusivamente para o pipeline **Governança de Grupos & Caça-Leads**.
- **Se `!remoteJid.endsWith('@g.us')` (DM / 1:1):** segue **100% livre** pelo pipeline original das Camadas 1–8 (`Soft-Pause` → `MessageDebouncer` → `AgentEngine` → `AtomicOutputGuard` → `outbox_queue`).

### Matriz de Isolamento: Caça-Leads vs. Atendimento Direto (1:1)

| Regra / Trava do Caça-Leads | Aplica em Grupos (`@g.us`) & Disparo Proativo | Aplica em Mensagem Direta Recebida no PME (1:1) |
| :--- | :---: | :---: |
| **Teto diário de 30 DMs (`dm_daily_cap`)** | Sim (apenas disparos proativos do Modo 3) | **Não** — atendimento receptivo é ilimitado e não consome a cota de 30/dia |
| **Espera de 15s / Cooldown de 7 min** | Sim | **Não** — responde normalmente após o debouncer padrão |
| **Chave Dupla (`APPROVAL`)** | Sim | **Não** — responde automaticamente via `AgentEngine` |
| **Horário Comercial & Rollover D+1** | Sim | **Não** — o MAX continua atendendo 24/7 quem chamar no privado |
| **Filtro Hiper-Restrito (Estágios 1–3)** | Sim | **Não** — conversa livre normal com o `AgentEngine` |
| **Grupo `PERMANENTLY_IGNORED`** | Sim (descarta eventos daquele grupo) | **Não** — se o mesmo contato chamar no privado, é atendido normalmente |
| **Opt-Out (`is_opt_out = 1`)** | Sim (bloqueia abordagens proativas) | **Não** — se o próprio cliente chamar no privado depois, o MAX atende normalmente |

A única interação do atendimento direto 1:1 com o CRM é **passiva e não bloqueante**: se o remetente já existir em `crm_leads`, o CRM atualiza o estágio para `NEGOTIATING` (e para `WON` em caso de agendamento/pedido), sem jamais barrar ou atrasar a resposta.

---

## 1. Blindagem da Camada 4 (`WhatsAppBaileysAdapter.js`) para Grupos em 512 MB RAM

### 1.1 Separação Física de `Bad MAC` em Grupo vs. DM
- **Problema:** Grupos movimentados rotacionam `sender-key` constantemente; uma falha isolada de descriptografia vinda de `@g.us` **jamais** pode acionar `_purgeAuthCredentials()` ou derrubar o socket da loja.
- **Regra obrigatória:** Ao detectar `Bad MAC`, `No matching sessions` ou `Decryption failed`, verificar se o JID de origem é `@g.us`. Se for grupo, incrementar contador leve de telemetria (`groupDecryptErrors`) e descartar o pacote sem tocar em `creds.json` nem reconectar o socket.

### 1.2 Descarte Precoce O(1) & Zero Download de Mídia em Grupos
- Em `messages.upsert`, se `remoteJid.endsWith('@g.us')`:
  1. Consultar cache O(1) em memória do parceiro (`allowedHuntGroupJids`: `Map<partnerId, Set<groupJid>>`), atualizado apenas quando a governança muda.
  2. Se `groupJid` **não** estiver em `HUNT_ACTIVE` (i.e. `PERMANENTLY_IGNORED`, `UNCLASSIFIED` ou `CRM_SYNC_ONLY`): **return imediato na linha 1** (`0` alocação, `0` leitura no SQLite, `0` download de mídia, `0` debouncer).
  3. Mesmo em grupos `HUNT_ACTIVE`: **nunca** baixar áudio, imagem, vídeo ou figurinha de grupo (descartar mensagens sem texto/caption imediatamente), eliminando custo de STT Whisper e pressão de RAM/CPU.

### 1.3 Descoberta Sob Demanda & Extração de 1 Grupo por Vez
- **Sincronização de lista de grupos (`listParticipatingGroups`):** disparada apenas sob demanda pelo botão *"Sincronizar Grupos"*, com cooldown de `5 minutos` por sessão. Chama `sock.groupFetchAllParticipating()`, extrai apenas `{ id, subject, participantCount, isAnnounce, isCommunity }`, persiste em `whatsapp_groups` e descarta o objeto da memória.
- **Extração de contatos (`extractSingleGroupContacts`):**
  - Adquire lock atômico no SQLite (`startExtractionJobAtomic`) garantindo **exatamente 1 grupo em extração por vez** por `partnerId`.
  - Chama `sock.groupMetadata(groupJid)` para aquele único grupo, filtra o próprio `phoneNumber`/`lidNumber` do bot, resolve dualmente `phoneE164` + `lidJid` e grava em **chunks de 50 registros** com `yield` de `25 ms` entre lotes.

### 1.4 Suporte a `quoted` Leve no `sendMessage`
- Estender `ChannelAdapter.sendMessage(sessionKey, chatId, text, options)` para aceitar `options.quotedMessage` contendo o objeto mínimo Baileys (`{ key: { remoteJid, id, participant, fromMe }, message: { conversation } }`) necessário para citar a mensagem exata do comprador no Modo 2 (`CATALOG_MATCH_PUBLIC`).

---

## 2. Funil de Triagem Hiper-Restrito em 3 Estágios

### Estágio 1 — Filtro Determinístico Anti-Ruído & Anti-Vendedor (`0` tokens, `< 1 ms`)
Descarta imediatamente se:
- `fromMe === true` ou remetente é o próprio número/`@lid` do bot;
- Texto ausente, figurinha, `< 10` caracteres ou `> 1.200` caracteres;
- Remetente marcado como `is_opt_out = 1` no CRM do parceiro;
- `source_message_id` já existente em `_inFlightHuntMessageIds` ou em `hunt_outreach_queue`;
- **Assinatura de Vendedor / Concorrente (Anti-Seller Score ≥ 2):**
  - Preços de oferta (`R$`, `\d+,\d{2}`, `"apenas x reais"`, `"por apenas"`);
  - Frases de oferta comercial (`"vendo"`, `"estou vendendo"`, `"disponível para venda"`, `"promoção"`, `"queima de estoque"`, `"entregamos"`, `"fazemos entrega"`, `"aceitamos cartão"`, `"aceito pix"`, `"chama no zap"`, `"chama no privado"`, `"interessados chamar"`, `"faço orçamento"`, `"trabalhamos com"`);
  - Links externos (`http://`, `https://`, `wa.me/`, `instagram.com/`, `bit.ly/`);
  - Mais de 4 linhas com emojis de tabela/preço (`✅`, `🔥`, `👇`, `💰`).
  - *Exceção controlada:* frase explícita de busca (`"procuro pra comprar"`, `"alguém vendendo"`, `"preciso de"`) neutraliza o score apenas quando **não** houver link de loja nem `"chama no zap"`.

### Estágio 2 — Índice Hiper-Restrito do Catálogo × Intenção de Demanda (`0` tokens, `< 2 ms`)
#### A. Compilador de Índice Hiper-Restrito (`CatalogLexiconIndex.js`)
- Indexa **exclusivamente** `catalog_items.name` e `catalog_items.category` (quando específica) dos itens ativos do parceiro — **nunca** descrições genéricas.
- Remove *stopwords* e blacklist lexical fixa (`"servico"`, `"produto"`, `"atendimento"`, `"profissional"`, `"completo"`, `"basico"`, `"premium"`, `"qualidade"`, `"barato"`, `"melhor"`, `"entrega"`, `"novo"`, `"usado"`, `"original"`, `"loja"`, `"venda"`, `"promocao"`, `"valor"`, `"preco"`, `"pacote"`, `"unidade"`, `"hora"`, `"dia"`).
- Gera apenas **tokens nucleares de domínio** (≥ 3 chars normalizados) e **n-gramas exatos do título** + variações diretas singular/plural (sem expansão semântica aberta).
- **Regra de Match Estrito:**
  - Título com 1 palavra nuclear: exige match de palavra exata (`\bpalavra\b`).
  - Título com 2+ palavras nucleares: exige **pelo menos 1 n-grama exato** OU **pelo menos 2 tokens nucleares** do mesmo item na mesma mensagem.

#### B. Dicionário Estrito de Intenção de Compra / Contratação (`BUYER_INTENT_PATTERNS`)
Só avança para o Estágio 3 se a mensagem também casar com pelo menos **1 gatilho explícito de demanda**:
- **Compra:** `"alguem vendendo"`, `"alguem vende"`, `"alguem tem pra vender"`, `"alguem tem para vender"`, `"procuro pra comprar"`, `"procuro para comprar"`, `"quero comprar"`, `"estou procurando"`, `"to procurando"`, `"onde compro"`, `"onde acho"`, `"onde encontro"`, `"preciso comprar"`, `"compro "`, `"alguem tem "`.
- **Serviço / Reparo:** `"alguem que faca"`, `"alguem faz"`, `"quem faz"`, `"alguem que conserte"`, `"alguem conserta"`, `"quem conserta"`, `"quem arruma"`, `"alguem arruma"`, `"quem mexe com"`, `"alguem mexe com"`, `"alguem indica"`, `"indicacao de"`, `"preciso de "`, `"precisando de "`, `"estou precisando"`, `"to precisando"`, `"quebrou"`, `"estragou"`, `"parou de funcionar"`, `"orcamento de"`, `"quanto custa"`, `"quanto ta"`, `"quanto fica"`.
- **Interrogativa Direta com Item Nuclear:** termina com `?`, `< 180` caracteres e contém n-grama exato do item.

### Estágio 3 — Classificador Semântico Conservador (`GroupLeadClassifierService.js`)
- Acionado apenas nos **1% a 3%** restantes.
- Usa `LlmRouter.generate()` existente (zero SDK novo, `temperature: 0.1`, timeout `8000 ms`, payload ~350 tokens contendo apenas os até 5 itens candidatos `{ id, name, type }` **sem preços**).
- Exige JSON estrito: `{ "intent": "BUYER|SELLER|QUESTION_UNRELATED|NOISE", "matchedItemIds": [...], "confidence": 0.0..1.0, "needSummary": "..." }`.
- **Critério Fail-Closed:** só aprova se `intent === 'BUYER'`, `confidence >= 0.85` e todos os `matchedItemIds` existirem ativos no SQLite do parceiro. Em caso de erro/timeout/JSON inválido, **descarta silenciosamente** (nunca arrisca falso positivo).

---

## 3. Modos Operacionais, Templates Determinísticos & Chave Dupla (`AUTO | APPROVAL`)

Modo efetivo: `effectiveMode = group.mode_override || config.global_mode`.

- **`SILENT_IGNORE`:** padrão seguro; ignora todos os grupos.
- **`CATALOG_MATCH_PUBLIC`:** responde citando (`quoted`) a mensagem do comprador no grupo. Se `group.is_announce === 1`, marca `SKIPPED_ANNOUNCE` no CRM sem tentar enviar.
- **`CATALOG_MATCH_DM`:** envia mensagem discreta no privado do remetente. Se o remetente só tiver `@lid` sem rota DM validada e sem `phone_e164`, marca `SKIPPED_UNROUTABLE_LID` no CRM para ação manual.

### Templates Determinísticos (Zero Alucinação de Preço)
Rotação de 4 variações naturais montadas exclusivamente com dados do SQLite (`displayName`, `firstName`, `groupSubject`, `matchedItemTitles`), nunca citando valores em `R$` na abordagem inicial.

### Chave Dupla (`AUTO` | `APPROVAL`) para Ambos os Modos
- A chave `group_hunter_configs.dispatch_approval_mode` vale **tanto para o Modo 2 (`CATALOG_MATCH_PUBLIC`) quanto para o Modo 3 (`CATALOG_MATCH_DM`)**.
- **Em `APPROVAL`:** todo gatilho válido entra em `hunt_outreach_queue` com `status = 'AWAITING_APPROVAL'` e acende notificação SSE (`crm.outreach_pending_approval`). Nada sai sem clique em **"Aprovar e Enviar"** (que recalcula fila/cota no ato) ou **"Descartar"**.
- **Em `AUTO`:** entra diretamente em `QUEUED_TODAY` (respeitando espera de 15s no DM ou cooldown de 7 min no grupo) ou `QUEUED_NEXT_DAY` (se o teto diário já foi atingido).

---

## 4. Rollover D+1 Personalizado por PME & Worker de Despacho (`GroupHunterDispatcher.js`)

- **Horário de Abertura da Fila (`rollover_open_time`):** configurável por cada PME (ex.: `08:30`, `09:00`, `18:00`). Ao criar a configuração inicial, o backend tenta inferir o horário de abertura a partir de `partners.working_hours` (fallback editável `'08:30'`).
- **Validade na Fila de Espera (`rollover_max_days_ttl`):** configurável por cada PME de `1` a `7` dias (padrão `3` dias). Passado esse prazo, disparos ainda represados são marcados como `EXPIRED` (mantendo o lead salvo no CRM).
- **Worker `GroupHunterDispatcher.js`:**
  - Registrado no `LifecycleManager` com ciclo leve de `5 segundos` (`.unref()`).
  - Executa `HuntQueueRepository.claimEligibleDispatchesAtomic(nowIso)` em `BEGIN IMMEDIATE`:
    1. Expira itens cujo `expires_at < nowIso`.
    2. Seleciona itens `QUEUED_TODAY` / `QUEUED_NEXT_DAY` com `scheduled_after_at <= nowIso` em ordem FIFO (`created_at ASC`).
    3. Revalida atomicamente: `partners.is_active === 1`, grupo ainda `HUNT_ACTIVE`, lead não `is_opt_out`.
    4. Verifica cota diária (`hunt_daily_counters`): se `sent_count >= cap`, reagenda atomicamente para `QUEUED_NEXT_DAY` (`D+1` no `rollover_open_time` da PME).
    5. No Modo 2, verifica cooldown do grupo (`public_cooldown_minutes`): se ainda em cooldown, adia `scheduled_after_at` sem perder o item.
    6. Aprovado: incrementa `hunt_daily_counters`, insere na `outbox_queue` existente (beneficiando-se do `claimDueOutbox` por lease de 60s) e atualiza status para `DISPATCHED_TO_OUTBOX`.

---

## 5. Encadeamento Sem Amnésia com o `AgentEngine` & Promoção no CRM

1. Ao despachar uma DM fria (`CATALOG_MATCH_DM`), o `GroupHunterDispatcher` faz upsert em `customers` (quando `phone_e164` disponível), injeta `{ last_hunt_origin_group, last_hunt_matched_items, last_hunt_need_summary }` em `customers.facts_json`, grava a mensagem de abertura em `messages` (`role = 'assistant'`) e atualiza `crm_leads.stage = 'CONTACTED'`.
2. Quando o lead responde no privado 1:1: `SessionManager` promove passivamente `crm_leads.stage` para `NEGOTIATING` (e registra `REPLIED_DM`) enquanto o `AgentEngine` atende livremente com todo o contexto e Trava Atômica.
3. Ao confirmar agendamento (`BookingService`) ou pedido (`OrderService`): hook pós-commit promove automaticamente o lead para `WON`, soma `estimated_value_cents` e grava `BOOKED`/`ORDERED` em `crm_activities`.
4. Detecção de Opt-Out no privado (*"não quero"*, *"para de mandar mensagem"*, *"remove meu número"*): marca `is_opt_out = 1`, `stage = 'OPT_OUT'` e cancela abordagens pendentes na `hunt_outreach_queue`.
