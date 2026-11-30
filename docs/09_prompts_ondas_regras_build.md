# AUTONMAX vNext — 09. Prompts Prontos por Onda com Regras de Build no Cabeçalho (Antigravity IDE)

**Como usar este arquivo:**
1. Salve os documentos `05_crm_governanca_grupos_schema.md`, `06_motor_caca_leads_blindagem.md`, `07_contratos_rest_eventos_ui_crm.md` e `08_roteiro_ondas_testes_layer9.md` dentro de `vnext/docs/`.
2. Execute **exatamente 1 Onda por vez** na Antigravity IDE, copiando o bloco completo da onda (já contendo as **Regras de Build & Invioláveis** no cabeçalho).
3. Só avance para a onda seguinte após confirmar `npm run verify` com **`exit code 0`**.

---

## PROMPT — ONDA 1 (Storage, Migration 005 & Repositórios CRM / Governança / Fila)

```markdown
Você é o agente de engenharia operando na **Antigravity IDE** dentro da pasta `vnext/` do projeto AUTONMAX vNext.

### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Diretório de Trabalho Exclusivo:** Opere **somente** dentro da pasta `vnext/`. **NUNCA** modifique, mova ou apague qualquer arquivo da pasta legada (`max_atendente_certificado area de trabalho/`).
- **Intocabilidade do PromptPin:** **NUNCA** altere `core/prompts/pme_base.v1.md` (o hash SHA-256 `f63c0d56c7f136c0...` deve permanecer 100% idêntico).
- **Intocabilidade da Trava Atômica:** Preserve integralmente `core/ai/AtomicOutputGuard.js` e os 3 Elos de preço autorizativo / desambiguação produto vs. serviço / confirmação determinística.
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - **ZERO SQL** fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - **ZERO cores hexadecimais hardcoded (`#[0-9a-fA-F]{3,8}`)**, **ZERO fontes fixas** e **ZERO imports diretos de `@capacitor/*`, `indexedDB` ou `localStorage`** dentro de `app-web/src/views/` e `app-web/src/components/`.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (use apenas módulos nativos do Node.js 24+ `node:sqlite`, `node:crypto`, `node:http` e o que já existe).
- **Orçamento de 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` criado deve usar `.unref()` e ser encerrado explicitamente no `LifecycleManager`. Todas as estruturas em memória (`Map`/`Set`) devem ter teto rígido ou limpeza garantida.
- **Isolamento Multi-Tenant (Zero IDOR):** Toda tabela e consulta SQL deve filtrar obrigatoriamente por `partner_id`; toda rota REST deve validar `canAccessPartner(req, partnerId)`.
- **Regra Soberana 1:1:** Mensagens diretas (`!remoteJid.endsWith('@g.us')`) recebidas no número do PME **NUNCA** podem sofrer qualquer restrição, atraso, aprovação ou consumo de cota do Caça-Leads.
- **Validação Obrigatória de Build:** Ao final desta onda, execute `npm run verify` dentro de `vnext/` e confirme **`exit code 0`** (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes passando).
- **Controle de Versão:** **NÃO** execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão do usuário.


### MISSÃO DA ONDA 1 — CAMADA 1 (STORAGE SQLITE WAL & REPOSITÓRIOS)
Leia atentamente `docs/05_crm_governanca_grupos_schema.md` e implemente integralmente a base transacional do CRM Nativo, Governança de Grupos e Fila Caça-Leads:

1. **Migration Idempotente (`core/storage/migrations/005_crm_and_group_hunter.js`):**
   - Crie exatamente as 8 tabelas (`group_hunter_configs`, `whatsapp_groups`, `crm_extraction_jobs`, `crm_leads`, `crm_lead_groups`, `crm_activities`, `hunt_outreach_queue`, `hunt_daily_counters`), o índice único parcial `idx_crm_extraction_one_running_per_partner` (`WHERE status = 'RUNNING'`) e os 8 índices compostos multi-tenant conforme o Doc 05.
   - Atualize `tests/layer1_storage.test.js` para validar as migrations `[1, 2, 3, 4, 5]` (ou sequência atual + `5`) e a criação das novas tabelas/índices.
2. **Novos Repositórios Canônicos (`core/storage/repositories/`):**
   - `GroupGovernanceRepository.js`: CRUD de `whatsapp_groups` e `group_hunter_configs` (incluindo `getEffectiveGroupPolicy`, `getAllowedHuntGroupJidsSet`, `updateHunterConfigWithRiskAck` e inferência inicial de `rollover_open_time` a partir de `partners.working_hours` com fallback `'08:30'`).
   - `CrmRepository.js`: `startExtractionJobAtomic` (garantindo 1 grupo por vez), `updateExtractionProgress`, `finishExtractionJob`, `upsertExtractedContactsChunk` (em `BEGIN IMMEDIATE`), `resolveAndMergeIdentity` (fusão `@lid` → `phone_e164`), CRUD de `crm_leads`, `crm_activities`, `promoteLeadOnSaleOrBooking` e `purgeExclusiveGroupContacts`.
   - `HuntQueueRepository.js`: `enqueueTriggerAtomic` (trava atômica `UNIQUE(partner_id, source_message_id)` sem bloqueio por dias), `claimEligibleDispatchesAtomic` (revalidação TOCTOU + cota diária + cooldown de grupo + rollover D+1 + inserção atômica na `outbox_queue`), `approveOutreachItem`, `rejectOutreachItem` e `expireStaleRolloverItems`.
3. **Verificação Obrigatória:**
   - Rode `npm run verify` dentro de `vnext/` e confirme `exit code 0` (72/72 testes atuais + validação da Migration 005).
```

---

## PROMPT — ONDA 2 (Blindagem Baileys, Funil Hiper-Restrito, Dispatcher & Zero Restrição 1:1)

```markdown
Você é o agente de engenharia operando na **Antigravity IDE** dentro da pasta `vnext/` do projeto AUTONMAX vNext.

### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Diretório de Trabalho Exclusivo:** Opere **somente** dentro da pasta `vnext/`. **NUNCA** modifique, mova ou apague qualquer arquivo da pasta legada (`max_atendente_certificado area de trabalho/`).
- **Intocabilidade do PromptPin:** **NUNCA** altere `core/prompts/pme_base.v1.md` (o hash SHA-256 `f63c0d56c7f136c0...` deve permanecer 100% idêntico).
- **Intocabilidade da Trava Atômica:** Preserve integralmente `core/ai/AtomicOutputGuard.js` e os 3 Elos de preço autorizativo / desambiguação produto vs. serviço / confirmação determinística.
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - **ZERO SQL** fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - **ZERO cores hexadecimais hardcoded (`#[0-9a-fA-F]{3,8}`)**, **ZERO fontes fixas** e **ZERO imports diretos de `@capacitor/*`, `indexedDB` ou `localStorage`** dentro de `app-web/src/views/` e `app-web/src/components/`.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (use apenas módulos nativos do Node.js 24+ `node:sqlite`, `node:crypto`, `node:http` e o que já existe).
- **Orçamento de 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` criado deve usar `.unref()` e ser encerrado explicitamente no `LifecycleManager`. Todas as estruturas em memória (`Map`/`Set`) devem ter teto rígido ou limpeza garantida.
- **Isolamento Multi-Tenant (Zero IDOR):** Toda tabela e consulta SQL deve filtrar obrigatoriamente por `partner_id`; toda rota REST deve validar `canAccessPartner(req, partnerId)`.
- **Regra Soberana 1:1:** Mensagens diretas (`!remoteJid.endsWith('@g.us')`) recebidas no número do PME **NUNCA** podem sofrer qualquer restrição, atraso, aprovação ou consumo de cota do Caça-Leads.
- **Validação Obrigatória de Build:** Ao final desta onda, execute `npm run verify` dentro de `vnext/` e confirme **`exit code 0`** (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes passando).
- **Controle de Versão:** **NÃO** execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão do usuário.


### MISSÃO DA ONDA 2 — CAMADAS 2, 3 E 4 (MOTOR CAÇA-LEADS & BLINDAGEM BAILEYS)
Leia atentamente `docs/06_motor_caca_leads_blindagem.md` (v1.1) e implemente todo o motor de grupos e caça-leads preservando 100% livre o atendimento direto 1:1:

1. **Blindagem de Grupos no `WhatsAppBaileysAdapter.js`:**
   - **Separação física de `Bad MAC`:** erro de descriptografia vindo de `@g.us` **nunca** chama `_purgeAuthCredentials()` nem desconecta o socket; apenas incrementa telemetria leve e descarta o pacote.
   - **Descarte precoce O(1) & Zero mídia em grupos:** grupos fora de `HUNT_ACTIVE` (incluindo `PERMANENTLY_IGNORED` e `UNCLASSIFIED`) retornam imediatamente na linha 1; grupos `HUNT_ACTIVE` descartam mídia sem texto/caption sem download nem STT.
   - **Descoberta & Extração:** implementar `listParticipatingGroups(sessionKey)` (cooldown de 5 min) e `fetchGroupParticipants(sessionKey, groupJid)` (para extração de 1 grupo por vez).
   - **Suporte a `quotedMessage` leve** em `sendMessage(sessionKey, chatId, text, options)`.
2. **Funil Hiper-Restrito em 3 Estágios (`core/domain/hunter/`):**
   - `CatalogLexiconIndex.js`: índice hiper-restrito por `partnerId` somente sobre `name` e `category` dos itens ativos, com blacklist lexical, n-gramas exatos e exigência de match estrito + `BUYER_INTENT_PATTERNS`.
   - `GroupLeadClassifierService.js`: Estágio 3 conservador usando `LlmRouter.generate()` (`temperature: 0.1`, timeout `8000 ms`, sem preços no prompt, fail-closed se `intent !== 'BUYER'` ou `confidence < 0.85`).
   - `GroupHunterService.js`: orquestração do funil (Estágios 1 → 2 → 3), gerador determinístico de `draft_message` (4 variações naturais sem valores em `R$`), extração em chunks de 50 + `yield` de `25 ms` (1 grupo por vez) e chave dupla (`AUTO` | `APPROVAL`) para ambos os modos.
   - `GroupHunterDispatcher.js`: worker leve a cada `5s` (`.unref()`, registrado no `LifecycleManager`) drenando `claimEligibleDispatchesAtomic` com rollover D+1 usando `rollover_open_time` da PME e encadeamento sem amnésia (`customers.facts_json` + mensagem de abertura em `messages`).
3. **Integração Passiva no `SessionManager.js`, `BookingService.js` e `OrderService.js`:**
   - **Bifurcação física na entrada:** mensagens diretas (`!remoteJid.endsWith('@g.us')`) seguem 100% livres no pipeline original sem nenhuma restrição do Caça-Leads (nem cota, nem espera de 15s, nem aprovação, nem bloqueio por grupo ignorado ou opt-out).
   - Atualização passiva e não bloqueante do CRM (`NEGOTIATING` ao responder no privado, `WON` ao confirmar agendamento/pedido, `OPT_OUT` ao pedir explicitamente para parar).
4. **Verificação Obrigatória:**
   - Rode `npm run verify` dentro de `vnext/` e confirme `exit code 0`.
```

---

## PROMPT — ONDA 3 (Gateway REST, Eventos SSE & Interface Offline-First CRM/Grupos)

```markdown
Você é o agente de engenharia operando na **Antigravity IDE** dentro da pasta `vnext/` do projeto AUTONMAX vNext.

### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Diretório de Trabalho Exclusivo:** Opere **somente** dentro da pasta `vnext/`. **NUNCA** modifique, mova ou apague qualquer arquivo da pasta legada (`max_atendente_certificado area de trabalho/`).
- **Intocabilidade do PromptPin:** **NUNCA** altere `core/prompts/pme_base.v1.md` (o hash SHA-256 `f63c0d56c7f136c0...` deve permanecer 100% idêntico).
- **Intocabilidade da Trava Atômica:** Preserve integralmente `core/ai/AtomicOutputGuard.js` e os 3 Elos de preço autorizativo / desambiguação produto vs. serviço / confirmação determinística.
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - **ZERO SQL** fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - **ZERO cores hexadecimais hardcoded (`#[0-9a-fA-F]{3,8}`)**, **ZERO fontes fixas** e **ZERO imports diretos de `@capacitor/*`, `indexedDB` ou `localStorage`** dentro de `app-web/src/views/` e `app-web/src/components/`.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (use apenas módulos nativos do Node.js 24+ `node:sqlite`, `node:crypto`, `node:http` e o que já existe).
- **Orçamento de 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` criado deve usar `.unref()` e ser encerrado explicitamente no `LifecycleManager`. Todas as estruturas em memória (`Map`/`Set`) devem ter teto rígido ou limpeza garantida.
- **Isolamento Multi-Tenant (Zero IDOR):** Toda tabela e consulta SQL deve filtrar obrigatoriamente por `partner_id`; toda rota REST deve validar `canAccessPartner(req, partnerId)`.
- **Regra Soberana 1:1:** Mensagens diretas (`!remoteJid.endsWith('@g.us')`) recebidas no número do PME **NUNCA** podem sofrer qualquer restrição, atraso, aprovação ou consumo de cota do Caça-Leads.
- **Validação Obrigatória de Build:** Ao final desta onda, execute `npm run verify` dentro de `vnext/` e confirme **`exit code 0`** (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes passando).
- **Controle de Versão:** **NÃO** execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão do usuário.


### MISSÃO DA ONDA 3 — CAMADAS 5 E 6 (API REST, SSE & UI OFFLINE-FIRST)
Leia atentamente `docs/07_contratos_rest_eventos_ui_crm.md` e exponha toda a gestão de CRM e Caça-Leads no Gateway REST e no painel PWA/Android:

1. **Rotas REST & SSE (`core/gateway/routes/`):**
   - Criar `GroupHunterRoutes.js` (`/groups`, `/groups/sync`, `/groups/:groupId/governance`, `/hunt/config` com trava `422 RISK_CONFIRMATION_REQUIRED`, `/hunt/queue`, `/approve`, `/reject`).
   - Criar `CrmRoutes.js` (`/crm/extract/:groupId` com trava `409 EXTRACTION_ALREADY_RUNNING`, `/crm/extract/status`, `/crm/leads`, `/crm/leads/:leadId`, `/notes`).
   - Registrar rotas e serviços em `Server.js` e `bin/start.js` (incluindo `GroupHunterDispatcher` no `LifecycleManager`) e emitir os 5 eventos SSE (`crm.extraction_progress`, `crm.lead_detected`, `crm.outreach_pending_approval`, `crm.outreach_sent`, `crm.lead_converted`) restritos por `partnerId`.
2. **Interface Offline-First (`app-web/src/`):**
   - Criar `app-web/src/views/GroupHunterView.js` (sub-abas: Fila de Aprovação 1-Clique, Meus Grupos com extração de 1 grupo por vez, Configurações & Segurança com chave dupla para ambos os modos + Horário de Abertura da Fila + **"Validade na Fila de Espera (em dias)"** com texto explicativo amigável **sem usar a sigla "TTL"** + Modal de Trava de Risco *"Deseja mesmo prosseguir?"*, e Agenda de Envios).
   - Criar `app-web/src/views/CrmView.js` (pipeline por estágios, busca/filtros por grupo, ficha completa com linha do tempo, notas e lead manual).
   - Integrar as novas abas no `AppShell.js`, `FrontendInitConfig.js`, `bootstrap.js` e adicionar estilos necessários usando exclusivamente tokens semânticos em `tokens.css` (mantendo 100% de conformidade com as 7 Invariantes de Frontend).
3. **Verificação Obrigatória:**
   - Rode `npm run verify` dentro de `vnext/` e confirme `exit code 0` (PromptPin OK + Static Boundary Audit OK + Web Build OK + testes passando).
```

---

## PROMPT — ONDA 4 (Suíte Ofensiva Layer 9, Validação 85/85 & Build APK Opcional)

```markdown
Você é o agente de engenharia operando na **Antigravity IDE** dentro da pasta `vnext/` do projeto AUTONMAX vNext.

### REGRAS DE BUILD & INVIOLÁVEIS (LEITURA OBRIGATÓRIA ANTES DE QUALQUER ALTERAÇÃO)
- **Diretório de Trabalho Exclusivo:** Opere **somente** dentro da pasta `vnext/`. **NUNCA** modifique, mova ou apague qualquer arquivo da pasta legada (`max_atendente_certificado area de trabalho/`).
- **Intocabilidade do PromptPin:** **NUNCA** altere `core/prompts/pme_base.v1.md` (o hash SHA-256 `f63c0d56c7f136c0...` deve permanecer 100% idêntico).
- **Intocabilidade da Trava Atômica:** Preserve integralmente `core/ai/AtomicOutputGuard.js` e os 3 Elos de preço autorizativo / desambiguação produto vs. serviço / confirmação determinística.
- **Auditoria Estática de Fronteiras (`scripts/verify.js`):**
  - **ZERO SQL** fora de `core/storage/repositories/` e `core/storage/migrations/`.
  - **ZERO cores hexadecimais hardcoded (`#[0-9a-fA-F]{3,8}`)**, **ZERO fontes fixas** e **ZERO imports diretos de `@capacitor/*`, `indexedDB` ou `localStorage`** dentro de `app-web/src/views/` e `app-web/src/components/`.
- **Zero Novas Dependências:** Não adicione pacotes ao `package.json` (use apenas módulos nativos do Node.js 24+ `node:sqlite`, `node:crypto`, `node:http` e o que já existe).
- **Orçamento de 512 MB RAM & Lifecycle Limpo:** Todo `setInterval`/`setTimeout` criado deve usar `.unref()` e ser encerrado explicitamente no `LifecycleManager`. Todas as estruturas em memória (`Map`/`Set`) devem ter teto rígido ou limpeza garantida.
- **Isolamento Multi-Tenant (Zero IDOR):** Toda tabela e consulta SQL deve filtrar obrigatoriamente por `partner_id`; toda rota REST deve validar `canAccessPartner(req, partnerId)`.
- **Regra Soberana 1:1:** Mensagens diretas (`!remoteJid.endsWith('@g.us')`) recebidas no número do PME **NUNCA** podem sofrer qualquer restrição, atraso, aprovação ou consumo de cota do Caça-Leads.
- **Validação Obrigatória de Build:** Ao final desta onda, execute `npm run verify` dentro de `vnext/` e confirme **`exit code 0`** (PromptPin OK + Static Boundary Audit OK + Web Build OK + 100% dos testes passando).
- **Controle de Versão:** **NÃO** execute `git commit` nem `git push` — deixe tudo pronto e validado para revisão do usuário.


### MISSÃO DA ONDA 4 — SUÍTE DE TESTES LAYER 9 (85/85) & VALIDAÇÃO FINAL DE BUILD
Leia atentamente `docs/08_roteiro_ondas_testes_layer9.md` (v1.1) e implemente a bateria completa de validação e segurança do novo módulo:

1. **Suíte `tests/layer9_crm_group_hunter.test.js` (13 Testes Obrigatórios em SQLite WAL real em disco):**
   - Implemente integralmente os **13 testes especificados no Doc 08**:
     1. Default-Deny & bloqueio estrito por origem de grupo (nunca bloqueio cruzado do lead);
     2. Extração de 1 grupo por vez (`409 EXTRACTION_ALREADY_RUNNING`) + micro-lotes de 50 sem `SQLITE_BUSY`;
     3. Resolução dual `@lid` + `phone_e164` e fusão automática (*Lead Merge*);
     4. Funil hiper-restrito Estágios 1 e 2 (anti-vendedor e abrangência mínima com `0` tokens);
     5. Estágio 3 conservador (fail-closed em baixa confiança/timeout);
     6. Trava por `source_message_id` sem bloqueio por dias (3 mensagens distintas = 3 abordagens válidas);
     7. Chave dupla (`AUTO` | `APPROVAL`) para ambos os modos (Público e DM);
     8. Trava de risco auditada (`422 RISK_CONFIRMATION_REQUIRED` + `audit_logs`);
     9. Cooldown 7 min, teto 30/dia, Rollover D+1 respeitando `rollover_open_time` da PME e expiração por Validade na Fila;
     10. Blindagem Baileys (`Bad MAC` em `@g.us` não purga `creds.json`, `is_announce = 1` marca `SKIPPED_ANNOUNCE`);
     11. Continuidade sem amnésia no privado + conversão automática `WON` + `OPT_OUT`;
     12. Isolamento multi-tenant hostil REST + repositórios (`100%` `403`/`404`);
     13. **Regressão Soberana 1:1:** mensagem direta recebida no PME funciona sem nenhuma restrição mesmo com cota `30/30` esgotada, modo `APPROVAL`, fora do expediente e remetente em grupo ignorado / opt-out.
2. **Integração no Pipeline Oficial (`scripts/verify.js`):**
   - Registre `tests/layer9_crm_group_hunter.test.js` no `scripts/verify.js`.
   - Verifique que nenhuma view/componente em `app-web/src/` exibe o jargão técnico `TTL`.
3. **Verificação Final & Sincronização Android:**
   - Execute `npm run verify` dentro de `vnext/` e confirme **`85/85` testes aprovados em 9 suítes (`exit code 0`)**.
   - Execute `node scripts/sync_android.js` para manter os assets web do APK sincronizados (não altere a keystore existente).
   - Entregue o relatório final com a saída completa do `npm run verify`.
```
