# AUTONMAX vNext — 07. Contratos REST, Eventos SSE/Webhooks & Interface Offline-First (CRM & Caça-Leads)

**Versão:** 1.0  
**Escopo:** Rotas REST `/api/v1/*`, contratos de risco (`422`), eventos em tempo real (SSE), telas Offline-First (`CrmView.js` e `GroupHunterView.js`) respeitando integralmente as 7 Invariantes de Frontend.

---

## 1. Contratos de API REST (Camada 5 — `core/gateway/routes/`)

Todas as rotas exigem `Authorization: Bearer <jwt>` ou `x-api-key` + validação estrita `canAccessPartner(req, partnerId)` no `AuthMiddleware.js`. Zero acesso cross-tenant (`403`/`404`).

### 1.1 Rotas de Governança de Grupos & Configuração (`GroupHunterRoutes.js`)

| Método | Rota | Descrição & Regras Críticas |
| :--- | :--- | :--- |
| **`GET`** | `/api/v1/partners/:partnerId/groups` | Lista grupos conhecidos separados por `governance_status` (`UNCLASSIFIED`, `HUNT_ACTIVE`, `CRM_SYNC_ONLY`, `PERMANENTLY_IGNORED`), além do job de extração ativo (se houver). |
| **`POST`** | `/api/v1/partners/:partnerId/groups/sync` | Dispara sincronização sob demanda via Baileys (`listParticipatingGroups`). Respeita cooldown de 5 minutos (`429 SYNC_COOLDOWN` se chamado antes). |
| **`PUT`** | `/api/v1/partners/:partnerId/groups/:groupId/governance` | Atualiza `governanceStatus` (`PERMANENTLY_IGNORED`, `CRM_SYNC_ONLY`, `HUNT_ACTIVE`, `UNCLASSIFIED`) e overrides opcionais (`modeOverride`, `cooldownMinutesOverride`, `dailyCapOverride`). Se marcado como `PERMANENTLY_IGNORED`, aceita flag opcional `purgeExclusiveContacts: true|false`. |
| **`GET`** | `/api/v1/partners/:partnerId/hunt/config` | Retorna `group_hunter_configs` atual, valores da Zona Segura, horário inferido de `working_hours` e consumo das cotas de hoje (`hunt_daily_counters`). |
| **`PUT`** | `/api/v1/partners/:partnerId/hunt/config` | Atualiza `globalMode`, `dispatchApprovalMode` (`AUTO` \| `APPROVAL`), `publicCooldownMinutes`, `publicDailyCap`, `dmDelaySeconds`, `dmDailyCap`, `rolloverOpenTime`, `rolloverMaxDaysTtl`, `respectBusinessHours`. **Trava de Risco:** se qualquer parâmetro ficar fora da Zona Segura (`cooldown < 7`, `publicCap > 30`, `dmDelay < 15`, `dmCap > 30`) e `riskConfirmation.accepted !== true`, retorna **`422 RISK_CONFIRMATION_REQUIRED`** com lista exata dos limites excedidos. |
| **`GET`** | `/api/v1/partners/:partnerId/hunt/queue` | Lista itens da `hunt_outreach_queue` filtráveis por `status` (`AWAITING_APPROVAL`, `QUEUED_TODAY`, `QUEUED_NEXT_DAY`, `SENT`, `EXPIRED`, `REJECTED`). |
| **`POST`** | `/api/v1/partners/:partnerId/hunt/queue/:outreachId/approve` | Aprova item `AWAITING_APPROVAL` (aceita edição opcional de `draftMessage` sem valores em `R$` alucinados), enfileirando para hoje ou D+1 conforme cota. |
| **`POST`** | `/api/v1/partners/:partnerId/hunt/queue/:outreachId/reject` | Descarta item `AWAITING_APPROVAL` (`status = 'REJECTED'`) e registra `OUTREACH_REJECTED` no CRM. |

#### Payload de Erro `422 RISK_CONFIRMATION_REQUIRED`
```json
{
  "error": "RISK_CONFIRMATION_REQUIRED",
  "message": "Os parâmetros escolhidos estão fora da Zona Segura recomendada e aumentam o risco de bloqueio ou banimento da linha no WhatsApp.",
  "exceededLimits": [
    { "field": "publicCooldownMinutes", "safeValue": 7, "requestedValue": 3 },
    { "field": "dmDailyCap", "safeValue": 30, "requestedValue": 60 }
  ]
}
```

### 1.2 Rotas do CRM Nativo & Extração de 1 Grupo por Vez (`CrmRoutes.js`)

| Método | Rota | Descrição & Regras Críticas |
| :--- | :--- | :--- |
| **`POST`** | `/api/v1/partners/:partnerId/crm/extract/:groupId` | Inicia extração assíncrona dos contatos de **apenas 1 grupo** (`CRM_SYNC_ONLY` ou `HUNT_ACTIVE`; bloqueado com `403 GROUP_IGNORED` para `PERMANENTLY_IGNORED` ou `UNCLASSIFIED`). Se já houver extração `RUNNING` para o parceiro, retorna **`409 EXTRACTION_ALREADY_RUNNING`** com dados do job atual. |
| **`GET`** | `/api/v1/partners/:partnerId/crm/extract/status` | Retorna o status do último job de extração (`RUNNING`, `COMPLETED`, `FAILED`) e progresso (`processedCount`, `totalParticipants`, `insertedCount`, `updatedCount`, `unresolvedLidCount`). |
| **`GET`** | `/api/v1/partners/:partnerId/crm/leads` | Lista paginada (`limit`, `offset`) com filtros por `stage`, `originGroupJid`, `search` (nome/telefone/interesse) e contadores agregados por estágio do funil. |
| **`GET`** | `/api/v1/partners/:partnerId/crm/leads/:leadId` | Retorna ficha completa do lead, todos os grupos de origem (`crm_lead_groups`), histórico de atividades (`crm_activities`) e abordagens na `hunt_outreach_queue`. |
| **`POST`** | `/api/v1/partners/:partnerId/crm/leads`** | Criação manual de lead pelo operador no painel. |
| **`PUT`** | `/api/v1/partners/:partnerId/crm/leads/:leadId` | Atualiza `stage`, `notes`, `tags`, `estimatedValueCents`, `displayName` ou `isOptOut`, gravando evento correspondente em `crm_activities`. |
| **`POST`** | `/api/v1/partners/:partnerId/crm/leads/:leadId/notes` | Adiciona anotação rápida na linha do tempo do lead (`NOTE_ADDED`). |

---

## 2. Eventos SSE em Tempo Real (`SseManager.js`)

Todos os eventos são emitidos estritamente no canal autenticado do `partnerId` (zero broadcast cross-tenant):

| Evento SSE | Quando é Emitido | Payload Mínimo |
| :--- | :--- | :--- |
| **`crm.extraction_progress`** | A cada lote de 50 contatos extraídos e na conclusão | `{ jobId, groupId, status, processedCount, totalParticipants, insertedCount, unresolvedLidCount }` |
| **`crm.lead_detected`** | Quando Estágio 3 aprova um comprador em grupo | `{ leadId, displayName, sourceGroupName, matchedItemTitles, needSummary, channelMode }` |
| **`crm.outreach_pending_approval`** | Quando novo item entra em `AWAITING_APPROVAL` | `{ outreachId, leadId, sourceGroupName, channelMode, draftMessage, pendingCount }` |
| **`crm.outreach_sent`** | Quando `GroupHunterDispatcher` envia à `outbox_queue` | `{ outreachId, leadId, channelMode, status }` |
| **`crm.lead_converted`** | Quando `BookingService` ou `OrderService` marca `WON` | `{ leadId, type, valueCents }` |

---

## 3. Especificação da Interface Offline-First (Camada 6 — `app-web/src/`)

### Regras Obrigatórias (7 Invariantes de Frontend)
- **Zero cores hexadecimais hardcoded (`#...`)** e **zero fontes fixas** em `views/` e `components/` — usar exclusivamente tokens semânticos de `tokens.css`.
- **Zero imports diretos de `@capacitor/*`, `indexedDB` ou `localStorage`** em `views/` e `components/` — tudo via `EnvironmentPorts` e `bootstrap.js`.
- **Mobile-first:** alvos de toque `>= 44x44px`, zero `overflow-x` e conversão automática de listas/tabelas em cartões no celular/APK Android.
- **Linguagem 100% Clara para o Lojista (Zero Jargão Técnico):** nunca exibir siglas como `TTL`, `TOCTOU`, `JID` ou `@g.us` na interface.

### 3.1 Nova View: `app-web/src/views/GroupHunterView.js` (Grupos & Caça-Leads)
Dividida em **4 sub-abas limpas** acessíveis pelo `AppShell.js`:

1. **Sub-aba "Fila de Aprovação" (Badge numérico ao vivo):**
   - Lista cartões de leads quentes aguardando aprovação (tanto Modo 2 Público quanto Modo 3 Privado).
   - Cada cartão mostra: **Nome do Lead**, **Grupo de Origem**, **Mensagem Original do Cliente**, **Item do Catálogo Identificado**, **Tipo de Envio (No Grupo / No Privado)** e campo editável com a mensagem pronta.
   - Botões grandes (`44px`): **"Aprovar e Enviar"** e **"Descartar"**.
2. **Sub-aba "Meus Grupos":**
   - Botão **"Sincronizar Grupos do WhatsApp"** (com indicação de cooldown).
   - Filtro rápido: *Novos (Aguardando Escolha)* · *Selecionados (Comerciais)* · *Ignorados Permanentemente*.
   - Em cada cartão de grupo:
     - Seletor de status: `Ativo no Caça-Leads` / `Apenas Extrair para o CRM` / `Ignorar Permanentemente (Família/Pessoal)`.
     - Botão **"Extrair Contatos deste Grupo"** (fica desabilitado com barra de progresso enquanto qualquer extração estiver em andamento, reforçando a trava de 1 grupo por vez).
     - Badge informativo se o grupo for *"Somente Admins falam"*.
3. **Sub-aba "Configurações & Segurança":**
   - **Modo de Atuação em Grupos:**
     - `Silêncio Total (Ignorar todos os grupos)` *(padrão)*
     - `Responder no Grupo (Educado + convite para o privado)`
     - `Chamar Discretamente no Privado (Invisível no grupo)`
   - **Chave Dupla de Controle (vale para Grupo e Privado):**
     - `Pedir minha aprovação antes de enviar (1 clique)` *(padrão recomendado)*
     - `Piloto Automático (Enviar sozinho respeitando os limites)`
   - **Limites de Proteção do WhatsApp:**
     - *Intervalo mínimo no mesmo grupo (minutos):* padrão **`7`**
     - *Máximo de respostas por dia em cada grupo:* padrão **`30`**
     - *Espera antes de chamar no privado (segundos):* padrão **`15`**
     - *Máximo de abordagens no privado por dia:* padrão **`30`**
     - **Modal de Trava de Risco:** ao tentar salvar qualquer valor mais agressivo que o padrão seguro, abre modal de confirmação explicando o risco real de bloqueio/banimento do número no WhatsApp com botão explícito **"Entendo os riscos — Deseja mesmo prosseguir?"**.
   - **Fila do Dia Seguinte & Expediente:**
     - *Horário de abertura da fila do dia seguinte:* preenchido automaticamente com o horário de abertura cadastrado da loja (editável, ex.: `08:30`, `18:00`).
     - *Respeitar horário de funcionamento da loja:* Toggle ON/OFF.
     - **Validade na Fila de Espera (em dias):** seletor de `1` a `7` dias (padrão `3` dias) acompanhado do texto explicativo obrigatório:
       > *"Aqui você escolhe por até quantos dias uma mensagem válida pode ficar aguardando na fila caso o limite diário seja atingido. Passado esse prazo, o envio automático expira para evitar chamar um cliente antigo, mas o contato continua salvo no seu CRM."*
4. **Sub-aba "Agenda de Envios (Hoje / Dia Seguinte)":**
   - Mostra medidor visual da cota usada hoje (ex.: `12 / 30 DMs hoje`), fila aguardando os `15s` / `7 min` e fila programada para o próximo dia útil.

### 3.2 Nova View: `app-web/src/views/CrmView.js` (CRM Nativo)
- **Topo:** Barra de resumo com contadores clicáveis por estágio (`Novos Contatos`, `Leads Quentes`, `Contatados`, `Em Negociação`, `Fechados / Ganhos`, `Perdidos`).
- **Filtros:** Busca instantânea (nome, telefone, interesse) + filtro por Grupo de Origem + botão **"+ Novo Lead Manual"**.
- **Lista de Cartões Mobile-First:** Nome, telefone (ou badge discreto *"Identificação protegida do grupo"* quando apenas `@lid`), estágio atual, grupos em que participa, resumo do interesse e valor estimado.
- **Painel de Detalhes do Lead:** Alterar estágio, adicionar nota rápida, ver linha do tempo completa (extração, detecção no grupo, envios, agendamentos/pedidos convertidos) e botão de opt-out manual.
