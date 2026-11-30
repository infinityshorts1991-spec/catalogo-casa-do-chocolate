# AUTONMAX vNext — 08. Roteiro de Execução em Ondas & Suíte de Testes Layer 9 (85/85)

**Versão:** 1.1  
**Escopo:** Plano cirúrgico de implementação em 4 Ondas incrementais para a Antigravity IDE, especificação dos 13 testes obrigatórios da suíte **Layer 9** (`tests/layer9_crm_group_hunter.test.js`) e critérios de aceite por onda.

---

## 1. Estratégia de Execução em 4 Ondas (Zero Big-Bang)

Para manter o `npm run verify` verde a cada passo e evitar regressões nas 8 camadas já blindadas (72 testes), a construção segue estritamente 4 ondas sequenciais:

| Onda | Foco Principal | Arquivos Criados / Alterados | Critério de Saída |
| :--- | :--- | :--- | :--- |
| **Onda 1** | **Storage & CRM Base (Camada 1)** | `005_crm_and_group_hunter.js`, `GroupGovernanceRepository.js`, `CrmRepository.js`, `HuntQueueRepository.js`, ajuste em `layer1_storage.test.js`. | `npm run verify` verde (`72/72` + migration 005 validada). |
| **Onda 2** | **Blindagem Baileys, Funil 3 Estágios & Dispatcher (Camadas 2–4)** | `WhatsAppBaileysAdapter.js`, `SessionManager.js`, `CatalogLexiconIndex.js`, `GroupLeadClassifierService.js`, `GroupHunterService.js`, `GroupHunterDispatcher.js`, hooks passivos em `BookingService.js` e `OrderService.js`. | `npm run verify` verde + isolamento 100% de DMs 1:1. |
| **Onda 3** | **Gateway REST, SSE & UI Offline-First (Camadas 5–6)** | `GroupHunterRoutes.js`, `CrmRoutes.js`, `Server.js`, `bin/start.js`, `GroupHunterView.js`, `CrmView.js`, `AppShell.js`, `FrontendInitConfig.js`, `bootstrap.js`, `tokens.css`. | `npm run verify` verde + Static Boundary Audit (zero hex/fontes/@capacitor em views) + Web Build OK. |
| **Onda 4** | **Suíte Ofensiva Layer 9 & Validação Final (85/85)** | `tests/layer9_crm_group_hunter.test.js`, registro em `scripts/verify.js`, re-sync/build opcional do APK Android. | `npm run verify` verde com **`85/85` testes em 9 suítes (`exit code 0`)**. |

---

## 2. Especificação da Suíte `tests/layer9_crm_group_hunter.test.js` (13 Testes Obrigatórios)

Todos os testes rodam em banco SQLite real em arquivo temporário (WAL), sem novas dependências e com encerramento limpo via `LifecycleManager`:

1. **Teste 1 — Default-Deny & Bloqueio Estrito por Origem de Grupo (Nunca Cruzado):**
   - Grupo `G_FAMILIA` marcado como `PERMANENTLY_IGNORED`; grupo `G_VENDAS` marcado como `HUNT_ACTIVE`.
   - Mesmo participante envia mensagem em `G_FAMILIA` → descartado na Camada 4 (`0` tokens, `0` escrita).
   - Mesmo participante envia mensagem em `G_VENDAS` → processado e detectado normalmente.
2. **Teste 2 — Extração Estritamente de 1 Grupo por Vez (TOCTOU Lock) & Chunks de 50:**
   - Grupo com 125 participantes (misturando `@s.whatsapp.net` e `@lid`).
   - Disparar 2 extrações simultâneas via `Promise.all` para o mesmo parceiro → exatamente **1 inicia** e a 2ª falha atomicamente com `409 EXTRACTION_ALREADY_RUNNING`.
   - Ao concluir, 125 registros processados em lotes de 50 sem `SQLITE_BUSY` e sem duplicar o próprio bot.
3. **Teste 3 — Resolução Dual (`@lid` + `phone_e164`) & Fusão Automática (*Lead Merge*):**
   - Lead extraído inicialmente apenas com `lid_jid` ganha depois `phone_e164` → `resolveAndMergeIdentity()` unifica sem perder `crm_lead_groups` nem `crm_activities`.
4. **Teste 4 — Funil Hiper-Restrito Estágios 1 e 2 (Anti-Vendedor & Abrangência Mínima):**
   - Catálogo com `"Troca de Tela Notebook"`.
   - Anúncios de concorrentes (*"Vendo notebook R$ 1500 chama no zap"*), ruído (*"Bom dia"*), e menção isolada (*"Comprei um notebook ontem"*) morrem nos Estágios 1 e 2 com **`0` chamadas ao `LlmRouter`**.
   - Mensagem real (*"Alguém indica quem faz troca de tela de notebook?"*) atravessa para o Estágio 3.
5. **Teste 5 — Classificador Conservador Estágio 3 (Fail-Closed):**
   - `confidence < 0.85`, `intent !== 'BUYER'`, `matchedItemId` inexistente ou timeout do LLM → **zero** disparo enfileirado.
   - `intent === 'BUYER'` com `confidence = 0.92` e item válido → gera `draft_message` determinístico sem valores em `R$`.
6. **Teste 6 — Trava por Mensagem de Origem (`source_message_id`) Sem Bloqueio por Dias:**
   - 10 entregas simultâneas do **mesmo `source_message_id`** → exatamente **1** registro em `hunt_outreach_queue`.
   - Mesmo lead envia **3 mensagens distintas** no mesmo dia sobre **3 itens diferentes** do catálogo → todas as **3** abordagens entram válidas na fila.
7. **Teste 7 — Chave Dupla (`AUTO` | `APPROVAL`) para Ambos os Modos (Público e DM):**
   - Em `APPROVAL`, tanto Modo 2 quanto Modo 3 ficam retidos em `AWAITING_APPROVAL` até chamada de `/approve` (ou descartados em `/reject`).
   - Em `AUTO`, entram diretamente em `QUEUED_TODAY` respeitando `15s` (DM) e `7 min` (Grupo).
8. **Teste 8 — Trava de Risco Auditada (`422 RISK_CONFIRMATION_REQUIRED`):**
   - `PUT /hunt/config` tentando reduzir cooldown para `3 min` ou subir teto DM para `60/dia` sem `riskConfirmation.accepted = true` → retorna `422 RISK_CONFIRMATION_REQUIRED`.
   - Com `riskConfirmation.accepted = true` → salva, registra em `risk_ack_json` e cria entrada em `audit_logs`.
9. **Teste 9 — Cooldown de 7 min, Teto Diário (30/dia), Rollover D+1 por PME & Validade na Fila:**
   - Simula 35 gatilhos válidos no mesmo dia: os `30` primeiros despacham respeitando o intervalo; os `5` excedentes entram atomicamente em `QUEUED_NEXT_DAY` agendados para `rollover_open_time` configurado pela PME (ex.: `18:00` para hamburgueria).
   - Item que ultrapassa `rollover_max_days_ttl` (Validade na Fila configurada) é marcado como `EXPIRED` preservando o lead no CRM.
10. **Teste 10 — Blindagem Baileys (`Bad MAC` em `@g.us`, `is_announce`, `@lid` não roteável):**
    - Erro `Bad MAC` em mensagem `@g.us` **não** apaga `creds.json` nem derruba o socket.
    - Grupo `is_announce = 1` no Modo 2 marca `SKIPPED_ANNOUNCE` sem erro na `outbox_queue`.
11. **Teste 11 — Continuidade Sem Amnésia no Privado & Conversão Automática (`WON` / `OPT_OUT`):**
    - DM fria despachada grava abertura em `messages` e contexto em `customers.facts_json`; resposta do lead promove CRM para `NEGOTIATING`; confirmação via `BookingService`/`OrderService` promove para `WON`.
    - Resposta de opt-out marca `is_opt_out = 1` e cancela pendentes na `hunt_outreach_queue`.
12. **Teste 12 — Isolamento Multi-Tenant Hostil (REST + Repositórios CRM/Grupos):**
    - `Tenant A` tenta ler/editar leads, aprovar fila, extrair grupos ou alterar configuração de `Tenant B` → `100%` bloqueado com `403`/`404`.
13. **Teste 13 — Regressão Soberana: Zero Restrição em Mensagens Diretas (1:1) Recebidas no PME:**
    - Mesmo com cota diária de 30 DMs **esgotada (`30/30`)**, chave em `APPROVAL`, fora do horário comercial, e remetente pertencente a um grupo `PERMANENTLY_IGNORED` (ou marcado como `is_opt_out = 1`):
    - Quando esse contato envia uma **mensagem direta (1:1)** para o número do PME, o `AgentEngine` atende imediatamente sem bloqueio, sem atraso de 15s, sem exigir aprovação e **sem consumir** `hunt_daily_counters`.

---

## 3. Checklist Final de Aceite do Módulo
- [ ] `PromptPin` SHA-256 idêntico (`f63c0d56c7f136c0...`).
- [ ] `Static Boundary Audit` 100% verde (zero SQL fora de `repositories/` e `migrations/`, zero hex/fontes/@capacitor em `views/` e `components/`).
- [ ] `Web Build` 100% verde (`app-web/dist` atualizado com `CrmView.js` e `GroupHunterView.js`).
- [ ] **85/85 testes** passando em 9 suítes (`Layers 1..9`, `exit code 0`).
- [ ] Zero timers/handles vazando no `LifecycleManager.shutdown()`.
- [ ] Zero menção ao termo técnico "TTL" na interface do usuário (`app-web/src/views/`).
