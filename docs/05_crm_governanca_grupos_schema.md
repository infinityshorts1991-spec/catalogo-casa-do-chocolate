# AUTONMAX vNext — 05. Arquitetura do CRM Nativo, Governança de Grupos & Schema SQLite (Migration 005)

**Versão:** 1.1  
**Escopo:** Módulo nativo de CRM, Governança de Grupos WhatsApp (`@g.us`) e Persistência Transacional SQLite WAL (`Migration 005`).  
**Compatibilidade:** AUTONMAX vNext (Camadas 1–8, 72 testes base, 512 MB RAM, Node.js 24+ `node:sqlite`).

---

## 1. Visão Macro & Fronteiras Arquiteturais

O subsistema **CRM Nativo + Governança de Grupos** nasce como módulo de primeira classe do **AUTON.MAX vNext**, respeitando integralmente o padrão de isolamento em camadas já auditado por `scripts/verify.js`:

1. **Intocabilidade do Núcleo Blindado:**
   - `core/prompts/pme_base.v1.md` permanece 100% intocado (SHA-256 do `PromptPin` preservado: `f63c0d56c7f136c0...`).
   - `core/ai/AtomicOutputGuard.js` e a Trava Atômica de 3 Elos (preço autorizativo, desambiguação produto/serviço e bloqueio de confirmação fantasma) permanecem soberanos.
   - Zero SQL fora de `core/storage/repositories/` e `core/storage/migrations/`.
   - Zero novas dependências externas no `package.json`.
   - Zero modificações na pasta legada (`max_atendente_certificado area de trabalho/`).
2. **Isolamento Multi-Tenant Estrito:**
   - Toda tabela nova possui `partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE` e índices compostos iniciando por `partner_id`.
   - Todo método de repositório exige `partnerId` obrigatório na cláusula `WHERE`, impedindo qualquer vetor IDOR.
3. **Preservação dos 72 Testes Existentes (Zero Regressão):**
   - A tabela existente `customers` (`UNIQUE(partner_id, phone_e164)`) não sofre alterações destrutivas.
   - O CRM Nativo opera em tabelas próprias (`crm_leads`, `crm_lead_groups`, `crm_activities`), vinculando-se a `customers.id` via chave estrangeira opcional (`customer_id`) sempre que o telefone E.164 estiver resolvido. Isso evita poluir `customers` com milhares de contatos frios extraídos de grupos ou com `@lid` ainda não resolvidos.

---

## 2. Invariantes de Produto & Regras de Negócio

### Invariante 1 — Bloqueio por Origem de Grupo (Nunca Bloqueio Cruzado do Lead)
- O status `PERMANENTLY_IGNORED` (ex.: grupos de família, igreja, condomínio pessoal) aplica-se **exclusivamente ao `group_jid` de origem do evento**, jamais à pessoa/telefone.
- **Regra formal:**
  - Evento chega de `group_jid = G_FAMILIA` (`PERMANENTLY_IGNORED`) → **Descartado imediatamente** na Camada 4 (`0` tokens, `0` escrita no banco, `0` disparo).
  - O **mesmo participante** envia mensagem em `group_jid = G_VENDAS_GV` (`HUNT_ACTIVE`) → **Processado normalmente** pelo funil Caça-Leads.
  - O **mesmo participante** envia mensagem direta (DM / privado 1:1) para a loja → **Atendido normalmente sem nenhuma restrição** pelo `AgentEngine`.
- O único bloqueio proativo que segue o **contato** (independente do grupo) é o `is_opt_out = 1` (quando o próprio lead pede explicitamente para não receber abordagens proativas; mesmo assim, se ele próprio chamar no privado depois, o atendimento receptivo 1:1 continua funcionando normalmente).

### Invariante 2 — Default-Deny em Grupos Recém-Descobertos
- Ao conectar qualquer sessão WhatsApp, todos os grupos existentes permanecem inativos (`UNCLASSIFIED`) até triagem explícita do usuário no painel.
- Nenhum grupo é escutado, respondido ou extraído sem ação explícita do usuário.

### Invariante 3 — Extração Estritamente de 1 Grupo por Vez (Single-Group Extraction Lock)
- Por `partner_id`, o sistema permite **no máximo 1 job de extração de contatos ativo simultaneamente** (`crm_extraction_jobs` com índice único parcial `WHERE status = 'RUNNING'`).
- Se o usuário tentar iniciar a extração de um segundo grupo enquanto o primeiro ainda está rodando, o backend retorna atomicamente `409 EXTRACTION_ALREADY_RUNNING` informando o grupo em andamento e seu progresso (`processed / total`).
- **Proteção SQLite WAL & 512 MB RAM:** A extração grava em **micro-lotes de 50 contatos** por transação `BEGIN IMMEDIATE`, com pausa cooperativa (`yield` de `25 ms`) entre lotes, garantindo que o lock de escrita nunca ultrapasse ~10 ms e jamais atrase atendimentos em tempo real dos outros tenants.

### Invariante 4 — Trava por Mensagem de Origem (Sem Bloqueio por Dias)
- O Caça-Leads **NÃO** bloqueia um lead por janela de `N` dias após uma abordagem.
- A deduplicação é estritamente vinculada à **mensagem de origem** (`UNIQUE(partner_id, source_message_id)` em `hunt_outreach_queue`):
  - Reentregas do Baileys, rajadas de webhook ou corridas TOCTOU sobre a **mesma mensagem** são bloqueadas atomicamente no SQLite (exatamente 1 gatilho processado).
  - Se o mesmo lead mandar **3 mensagens distintas** no mesmo dia perguntando por **3 produtos/serviços diferentes do catálogo**, **todas as 3 abordagens são válidas**, sujeitas apenas ao cooldown de grupo (Modo 2) e ao teto diário + fila do dia seguinte (Rollover D+1).

### Invariante 5 — Parâmetros Personalizáveis com Trava de Risco Auditada
- **Padrões de Fábrica (Zona Segura):**
  - Modo 2 (Público no Grupo): cooldown mínimo = **`7` minutos** por grupo; teto diário = **`30` mensagens/dia** por grupo.
  - Modo 3 (Privado / DM): espera antes do envio = **`15` segundos**; teto diário = **`30` DMs/dia** por parceiro/linha.
  - Chave Dupla de Execução (para **ambos os modos**, Público e DM): **`APPROVAL` (Aprovação 1-clique)** como padrão inicial seguro, alternável livremente para **`AUTO` (Piloto Automático)**.
  - Horário de Abertura da Fila D+1 (`rollover_open_time`): configurável por PME (preenchido automaticamente a partir de `partners.working_hours` quando disponível, com fallback editável `'08:30'`).
  - Validade na Fila de Espera (`rollover_max_days_ttl`): configurável por PME de `1` a `7` dias (padrão `3` dias). **Nunca exibir a sigla técnica "TTL" na interface do usuário.**
- **Alteração Fora da Zona Segura (`publicCooldownMinutes < 7` OR `publicDailyCap > 30` OR `dmDelaySeconds < 15` OR `dmDailyCap > 30`):**
  - O backend **rejeita com `422 RISK_CONFIRMATION_REQUIRED`** caso o payload não contenha `riskConfirmation: { accepted: true, acknowledgedLimits: [...] }`.
  - A UI exibe obrigatoriamente o alerta de risco (spam, expulsão de grupo, bloqueio/banimento da linha pelo WhatsApp) com trava explícita **"Deseja mesmo prosseguir?"** antes de enviar o aceite.
  - Cada aceite é gravado em `group_hunter_configs.risk_ack_json` e registrado na tabela `audit_logs` com timestamp e valores antigos/novos.

---

## 3. Modelo de Dados do CRM Nativo

### Estágios Canônicos do Pipeline (`crm_leads.stage`)
1. **`NEW_CONTACT`**: Contato extraído passivamente de um grupo selecionado (`CRM_SYNC_ONLY` / `HUNT_ACTIVE`), ainda sem sinal de compra.
2. **`HOT_LEAD`**: Lead capturado pelo Caça-Leads com necessidade real vinculada a um ou mais itens do catálogo (`intent = BUYER`).
3. **`CONTACTED`**: Abordagem enviada (no grupo ou no DM) ou aguardando resposta do lead.
4. **`NEGOTIATING`**: Lead respondeu no privado e está em atendimento ativo (IA ou humano via `soft-pause`).
5. **`WON`**: Conversão automática disparada quando `BookingService` confirma agendamento ou `OrderService` confirma pedido para aquele `phone_e164` / `customer_id` (ou marcação manual).
6. **`LOST`**: Marcado manualmente pelo operador como oportunidade encerrada sem venda.
7. **`OPT_OUT`**: Lead solicitou não receber abordagens comerciais proativas.

### Resolução Dual de Identidade (`phone_e164` + `lid_jid`)
- `contact_key`: chave determinística por parceiro:
  - Se `phone_e164` conhecido → `'pn:' + phone_e164` (ex.: `pn:5533999998888`)
  - Se apenas `@lid` conhecido → `'lid:' + lid_numeric` (ex.: `lid:209844267176027`)
- **Fusão Automática (*Lead Merge*):** Se um lead foi extraído inicialmente apenas com `lid_jid` e posteriormente o Baileys resolve seu `phone_e164`, `CrmRepository.resolveAndMergeIdentity()` executa em `BEGIN IMMEDIATE`:
  - Se não existe lead com `pn:<e164>`: atualiza `phone_e164`, `contact_key` e vincula `customer_id`.
  - Se já existe lead com `pn:<e164>`: transfere `crm_lead_groups`, `crm_activities` e `hunt_outreach_queue` do registro `@lid` para o registro `pn:<e164>`, preserva `lid_jid` no registro principal e remove o registro órfão sem perder histórico.

---

## 4. Schema SQLite Completo — `core/storage/migrations/005_crm_and_group_hunter.js`

A migration `005` é 100% idempotente (`CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`) e segue o padrão de `BEGIN IMMEDIATE ... COMMIT` do `migrations/index.js`.

```sql
-- ============================================================================
-- MIGRATION 005: CRM Nativo, Governança de Grupos & Caça-Leads Inteligente
-- ============================================================================

-- 1. Configuração Global do Caça-Leads por Parceiro (1 linha por tenant)
CREATE TABLE IF NOT EXISTS group_hunter_configs (
  partner_id               TEXT PRIMARY KEY REFERENCES partners(id) ON DELETE CASCADE,
  global_mode              TEXT NOT NULL DEFAULT 'SILENT_IGNORE'
                           CHECK(global_mode IN ('SILENT_IGNORE', 'CATALOG_MATCH_PUBLIC', 'CATALOG_MATCH_DM')),
  dispatch_approval_mode   TEXT NOT NULL DEFAULT 'APPROVAL'
                           CHECK(dispatch_approval_mode IN ('AUTO', 'APPROVAL')),
  public_cooldown_minutes  INTEGER NOT NULL DEFAULT 7 CHECK(public_cooldown_minutes >= 1 AND public_cooldown_minutes <= 1440),
  public_daily_cap         INTEGER NOT NULL DEFAULT 30 CHECK(public_daily_cap >= 1 AND public_daily_cap <= 500),
  dm_delay_seconds         INTEGER NOT NULL DEFAULT 15 CHECK(dm_delay_seconds >= 5 AND dm_delay_seconds <= 3600),
  dm_daily_cap             INTEGER NOT NULL DEFAULT 30 CHECK(dm_daily_cap >= 1 AND dm_daily_cap <= 500),
  rollover_open_time       TEXT NOT NULL DEFAULT '08:30', -- HH:MM configurável por PME (auto-preenchido via working_hours)
  rollover_max_days_ttl    INTEGER NOT NULL DEFAULT 3 CHECK(rollover_max_days_ttl >= 1 AND rollover_max_days_ttl <= 7),
  respect_business_hours   INTEGER NOT NULL DEFAULT 1 CHECK(respect_business_hours IN (0, 1)),
  risk_ack_json            TEXT, -- JSON com histórico de aceites de parâmetros fora da zona segura
  updated_at               TEXT NOT NULL
);

-- 2. Governança de Grupos WhatsApp por Parceiro
CREATE TABLE IF NOT EXISTS whatsapp_groups (
  id                        TEXT PRIMARY KEY,
  partner_id                TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  session_key               TEXT NOT NULL,
  group_jid                 TEXT NOT NULL, -- sempre termina com @g.us
  subject                   TEXT NOT NULL DEFAULT 'Grupo sem nome',
  participant_count         INTEGER NOT NULL DEFAULT 0,
  is_announce               INTEGER NOT NULL DEFAULT 0 CHECK(is_announce IN (0, 1)), -- 1 = somente admins falam
  is_community              INTEGER NOT NULL DEFAULT 0 CHECK(is_community IN (0, 1)),
  governance_status         TEXT NOT NULL DEFAULT 'UNCLASSIFIED'
                            CHECK(governance_status IN ('UNCLASSIFIED', 'PERMANENTLY_IGNORED', 'CRM_SYNC_ONLY', 'HUNT_ACTIVE')),
  mode_override             TEXT DEFAULT NULL
                            CHECK(mode_override IS NULL OR mode_override IN ('SILENT_IGNORE', 'CATALOG_MATCH_PUBLIC', 'CATALOG_MATCH_DM')),
  cooldown_minutes_override INTEGER DEFAULT NULL
                            CHECK(cooldown_minutes_override IS NULL OR (cooldown_minutes_override >= 1 AND cooldown_minutes_override <= 1440)),
  daily_cap_override        INTEGER DEFAULT NULL
                            CHECK(daily_cap_override IS NULL OR (daily_cap_override >= 1 AND daily_cap_override <= 500)),
  last_public_reply_at      TEXT,
  last_synced_at            TEXT NOT NULL,
  last_extracted_at         TEXT,
  created_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  UNIQUE(partner_id, group_jid)
);

-- 3. Controle Atômico de Extração (1 Grupo por Vez por Parceiro)
CREATE TABLE IF NOT EXISTS crm_extraction_jobs (
  id                       TEXT PRIMARY KEY,
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  group_id                 TEXT NOT NULL REFERENCES whatsapp_groups(id) ON DELETE CASCADE,
  group_jid                TEXT NOT NULL,
  status                   TEXT NOT NULL CHECK(status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  total_participants       INTEGER NOT NULL DEFAULT 0,
  processed_count          INTEGER NOT NULL DEFAULT 0,
  inserted_count           INTEGER NOT NULL DEFAULT 0,
  updated_count            INTEGER NOT NULL DEFAULT 0,
  unresolved_lid_count     INTEGER NOT NULL DEFAULT 0,
  error_message            TEXT,
  started_at               TEXT NOT NULL,
  finished_at              TEXT
);

-- Trava física SQLite: apenas 1 job RUNNING por parceiro simultaneamente
CREATE UNIQUE INDEX IF NOT EXISTS idx_crm_extraction_one_running_per_partner
  ON crm_extraction_jobs(partner_id)
  WHERE status = 'RUNNING';

-- 4. Tabela Principal do CRM Nativo (Leads & Contatos)
CREATE TABLE IF NOT EXISTS crm_leads (
  id                       TEXT PRIMARY KEY,
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  customer_id              TEXT REFERENCES customers(id) ON DELETE SET NULL,
  contact_key              TEXT NOT NULL, -- 'pn:5533...' ou 'lid:2098...'
  phone_e164               TEXT,
  lid_jid                  TEXT,
  display_name             TEXT,
  stage                    TEXT NOT NULL DEFAULT 'NEW_CONTACT'
                           CHECK(stage IN ('NEW_CONTACT', 'HOT_LEAD', 'CONTACTED', 'NEGOTIATING', 'WON', 'LOST', 'OPT_OUT')),
  origin_type              TEXT NOT NULL DEFAULT 'GROUP_EXTRACTION'
                           CHECK(origin_type IN ('GROUP_EXTRACTION', 'GROUP_HUNT', 'DIRECT_MESSAGE', 'MANUAL')),
  origin_group_jid         TEXT,
  origin_group_name        TEXT,
  interest_summary         TEXT,
  matched_catalog_ids_json TEXT NOT NULL DEFAULT '[]',
  tags_json                TEXT NOT NULL DEFAULT '[]',
  notes                    TEXT,
  estimated_value_cents    INTEGER NOT NULL DEFAULT 0,
  is_opt_out               INTEGER NOT NULL DEFAULT 0 CHECK(is_opt_out IN (0, 1)),
  opt_out_at               TEXT,
  last_interaction_at      TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  UNIQUE(partner_id, contact_key)
);

-- 5. Associação N:N Lead <-> Grupos de Origem (Enriquecimento sem Duplicar Lead)
CREATE TABLE IF NOT EXISTS crm_lead_groups (
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  lead_id                  TEXT NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  group_jid                TEXT NOT NULL,
  group_name               TEXT,
  first_seen_at            TEXT NOT NULL,
  last_seen_at             TEXT NOT NULL,
  PRIMARY KEY (partner_id, lead_id, group_jid)
);

-- 6. Linha do Tempo / Atividades do CRM
CREATE TABLE IF NOT EXISTS crm_activities (
  id                       TEXT PRIMARY KEY,
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  lead_id                  TEXT NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  activity_type            TEXT NOT NULL
                           CHECK(activity_type IN (
                             'EXTRACTED', 'HUNT_DETECTED', 'OUTREACH_QUEUED', 'OUTREACH_APPROVED',
                             'OUTREACH_REJECTED', 'OUTREACH_SENT', 'STAGE_CHANGED', 'NOTE_ADDED',
                             'REPLIED_DM', 'BOOKED', 'ORDERED', 'OPT_OUT'
                           )),
  summary                  TEXT NOT NULL,
  metadata_json            TEXT NOT NULL DEFAULT '{}',
  created_at               TEXT NOT NULL
);

-- 7. Fila de Abordagens do Caça-Leads (Deduplicação por Mensagem + Aprovação + Rollover D+1)
CREATE TABLE IF NOT EXISTS hunt_outreach_queue (
  id                       TEXT PRIMARY KEY,
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  session_key              TEXT NOT NULL,
  lead_id                  TEXT NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  source_group_jid         TEXT NOT NULL,
  source_group_name        TEXT NOT NULL,
  source_message_id        TEXT NOT NULL, -- ID único da mensagem de origem no WhatsApp
  source_message_text      TEXT NOT NULL, -- truncado em 400 chars
  source_quoted_key_json   TEXT,          -- { remoteJid, id, participant, fromMe } mínimo p/ quote no Modo 2
  sender_jid               TEXT NOT NULL, -- JID real p/ DM ou referência
  sender_lid_jid           TEXT,
  channel_mode             TEXT NOT NULL CHECK(channel_mode IN ('CATALOG_MATCH_PUBLIC', 'CATALOG_MATCH_DM')),
  approval_required        INTEGER NOT NULL DEFAULT 1 CHECK(approval_required IN (0, 1)),
  matched_catalog_ids_json TEXT NOT NULL,
  matched_item_titles_json TEXT NOT NULL,
  classifier_confidence    REAL NOT NULL,
  need_summary             TEXT,
  draft_message            TEXT NOT NULL,
  status                   TEXT NOT NULL
                           CHECK(status IN (
                             'AWAITING_APPROVAL', 'QUEUED_TODAY', 'QUEUED_NEXT_DAY',
                             'DISPATCHED_TO_OUTBOX', 'SENT', 'REJECTED', 'EXPIRED',
                             'SKIPPED_ANNOUNCE', 'SKIPPED_UNROUTABLE_LID', 'FAILED'
                           )),
  scheduled_date_str       TEXT NOT NULL, -- YYYY-MM-DD no fuso do parceiro
  scheduled_after_at       TEXT NOT NULL, -- ISO UTC (ex.: now + 15s, ou D+1 rollover_open_time em UTC)
  expires_at               TEXT NOT NULL, -- Prazo de validade na fila de espera
  outbox_id                TEXT,
  last_error               TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  -- Trava atômica definitiva: nunca disparar 2x para a mesma mensagem de origem
  UNIQUE(partner_id, source_message_id)
);

-- 8. Contadores Diários Atômicos (Teto Público por Grupo & Teto DM por Parceiro)
CREATE TABLE IF NOT EXISTS hunt_daily_counters (
  partner_id               TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  date_str                 TEXT NOT NULL, -- YYYY-MM-DD no fuso local do parceiro
  scope_type               TEXT NOT NULL CHECK(scope_type IN ('GROUP_PUBLIC', 'PARTNER_DM')),
  scope_key                TEXT NOT NULL, -- group_jid (para GROUP_PUBLIC) ou session_key (para PARTNER_DM)
  sent_count               INTEGER NOT NULL DEFAULT 0,
  last_dispatched_at       TEXT,
  updated_at               TEXT NOT NULL,
  PRIMARY KEY (partner_id, date_str, scope_type, scope_key)
);

-- ============================================================================
-- ÍNDICES COMPOSTOS MULTI-TENANT (Performance em 512 MB RAM / SQLite WAL)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_wa_groups_partner_status
  ON whatsapp_groups(partner_id, governance_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_crm_leads_partner_stage_updated
  ON crm_leads(partner_id, stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_crm_leads_partner_phone
  ON crm_leads(partner_id, phone_e164);

CREATE INDEX IF NOT EXISTS idx_crm_leads_partner_lid
  ON crm_leads(partner_id, lid_jid);

CREATE INDEX IF NOT EXISTS idx_crm_lead_groups_partner_group
  ON crm_lead_groups(partner_id, group_jid);

CREATE INDEX IF NOT EXISTS idx_crm_activities_partner_lead_created
  ON crm_activities(partner_id, lead_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hunt_queue_dispatch
  ON hunt_outreach_queue(status, scheduled_after_at ASC);

CREATE INDEX IF NOT EXISTS idx_hunt_queue_partner_status_created
  ON hunt_outreach_queue(partner_id, status, created_at DESC);
```

---

## 5. Novos Repositórios da Camada 1 (`core/storage/repositories/`)

Para preservar 100% da separação de camadas (`Static Boundary Audit` — SQL restrito à Camada 1), criamos **3 repositórios enxutos** que estendem o padrão `DatabaseManager.js` (com `BEGIN IMMEDIATE` + retry curto contra `SQLITE_BUSY`):

| Repositório | Responsabilidade Exclusiva | Operações Atômicas Críticas (`BEGIN IMMEDIATE`) |
| :--- | :--- | :--- |
| **`GroupGovernanceRepository.js`** | CRUD e cache de `whatsapp_groups` e `group_hunter_configs`. | `upsertDiscoveredGroupsBatch`, `setGroupStatus`, `updateHunterConfigWithRiskAck`, `getEffectiveGroupPolicy` (mescla global + override por grupo), `getAllowedHuntGroupJidsSet`. |
| **`CrmRepository.js`** | Gestão de `crm_leads`, `crm_lead_groups`, `crm_activities` e `crm_extraction_jobs`. | `startExtractionJobAtomic` (garante 1 grupo por vez via índice parcial), `upsertExtractedContactsChunk` (lotes de 50), `resolveAndMergeIdentity`, `promoteLeadOnSaleOrBooking` (`WON`), `purgeExclusiveGroupContacts` (opcional ao ignorar um grupo posteriormente). |
| **`HuntQueueRepository.js`** | Gestão de `hunt_outreach_queue` e `hunt_daily_counters`. | `enqueueTriggerAtomic` (trava por `UNIQUE(partner_id, source_message_id)` + checagem de cota/rollover D+1), `claimEligibleDispatchesAtomic` (reserva cota diária + checa cooldown do grupo + enfileira na `outbox_queue` na mesma transação), `approveOutreachItem`, `rejectOutreachItem`, `expireStaleRolloverItems`. |
