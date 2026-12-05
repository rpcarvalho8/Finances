# DECISIONS

> **2026-11-06:** o Rui respondeu às perguntas Q1–Q5 de `ANALISE_CLAUDE.md` e aprovou avançar com a Fase A. Também ficou decidido desligar até às fases C/D: AI Advisor, armazenamento de chaves de corretoras (`/api/settings/api-keys`) e ligação bancária (callback Enable Banking). Q6 (estrutura dos ficheiros) continua em aberto e bloqueia a B1.

Open decisions that **block** implementation after Phase 0. Items stay **PENDING** until a human records an outcome here (or in a follow-up commit). SEC-D01 and SEC-D02 were decided 2026-09-20.

Format: ID, question, context, options, recommendation (non-binding), status.

---

## SEC-D01 — Secret remediation for committed PEM (and history)

- **Question:** How should the Enable Banking private key file `e05443a5-…pem` be removed, and should git history be rewritten?
- **Context:** Key is in the initial commit on `main`. At decision time `.gitignore` did not ignore `*.pem` and the application id was hardcoded to the same UUID. See SECURITY_AUDIT SEC-A01.
- **Options:**
  1. Rotate key at Enable Banking, delete file in a forward commit, keep history (key remains recoverable from SHA `170427a`).
  2. Rotate key, then `git filter-repo` / BFG, force-push `main` (destructive; all clones must re-clone).
  3. Leave file, privatize repo only (insufficient if the repo was ever cloned).
- **Recommendation:** (2) if any clone may have been public or shared; otherwise (1)+immediate rotation still required. **Never** commit a replacement PEM.
- **Status:** **DECIDED** (2026-09-20) — **Option 1.** Rotate the Enable Banking key out-of-band (human, provider console; SEC-004). Delete the PEM in a **forward** commit. **Do not** rewrite git history or force-push. The key remains recoverable from SHA `170427a` and is treated as **burned**. Never commit a replacement PEM.
- **Blocks:** SEC-004 (console rotation still human-owned)

---

## SEC-D02 — Committed `local.db`

- **Question:** Delete `local.db` from the tree, gitignore it, and/or purge history?
- **Context:** Different schema from `lib/db.ts`; small sample rows. See DATABASE_AUDIT.
- **Options:** Delete forward-only vs history purge vs keep as fixture (not recommended).
- **Recommendation:** Delete + gitignore `*.db`; do not use as a test fixture without synthetic data.
- **Status:** **DECIDED** (2026-09-20) — Delete `local.db` from the working tree and gitignore `*.db` / `local.db`. Forward commit only; **no** history purge. History still contains the file at SHA `170427a`.
- **Blocks:** DB-001 (canonical schema freeze still PENDING as DB-D01)

---

## SEC-D03 — Household PII in `scripts/seed.ts`

- **Question:** Keep real-looking household seed, replace with synthetic demo data, or move seed out of git?
- **Context:** Salaries, employers, merchants, family names. Required for the current UI demo.
- **Options:** Anonymize in-repo / private data pack / leave as-is because repo is private.
- **Recommendation:** Synthetic seed in git; real import via CSV locally (not committed).
- **Status:** **DECIDED** (2026-11-06, Rui) — Seed sintético no git; retirar também os valores pessoais fixos do código da app (páginas, `ai-advisor`, defaults de `budgets`). Dados reais só por importação local a partir de `private-data/` (ignorada pelo git). Executa na A2.
- **Blocks:** SEC-005 (not to run without approval — rewrites data the UI relies on)

---

## SEC-D04 — Next.js security upgrade

- **Question:** Upgrade Next 14.2.3 despite possible App Router / config breakage (`serverExternalPackages` already invalid on 14.2.3)?
- **Context:** `npm audit` critical/high on `next`; vendor advisory to a patched release.
- **Options:** Patch-level 14.2.x vs jump to last 14.2 patch vs Next 15 (would make `serverExternalPackages` valid).
- **Recommendation:** Move to the latest patched 14.2.x first (smallest). Next 15 is a separate decision.
- **Status:** **DECIDED** (2026-11-06, Rui) — Subir já para `next@14.2.35` (A2). Next 15/16 fica como tarefa própria depois da Fase A.
- **Blocks:** SEC-006

---

## AUTH-D01 — Authentication model

- **Question:** Session-based login for household members vs single shared password vs bind to OS user only (localhost assumption)?
- **Context:** Env sketches two passwords (`RUI_PASSWORD`, `ANA_PASSWORD`) but no code. Target wants Users + Households.
- **Options:**
  1. Localhost-only (firewall) — still no Auth in app.
  2. One household PIN.
  3. Per-user passwords using `users` table.
- **Recommendation:** (3) aligned with target; (1) is unacceptable if Open Banking tunnels remain.
- **Status:** **DECIDED e implementado** (A3, 2026-11-13) — Password por pessoa (scrypt, mín. 12 caracteres), sessão no servidor (tabela `sessions`, só o SHA-256 do token), cookie `HttpOnly; SameSite=Lax` (`Secure` com `COOKIE_SECURE=true`), 30 dias deslizantes, limite de 5 falhas/15 min, verificação de `Origin` em escritas. Utilizadores criados só por `npm run user` no PC. App no PC do Rui, rede de casa.
- **Blocks:** AUTH-001 and all public-network deploys

---

## AUTH-D02 — Authorization granularity

- **Question:** Can Ana see Rui’s personal account? Can either see LUMEU?
- **Context:** Today everyone sees everything. Goals API already mixes `familia` into personal queries.
- **Status:** **DECIDED** (2026-11-06, Rui) — Rui e Ana veem as contas pessoais um do outro e a conjunta. Isolamento é por agregado (household), não por pessoa.
- **Blocks:** AUTH-002

---

## DB-D01 — Canonical schema

- **Question:** Is `lib/db.ts` `initDB()` the source of truth (INTEGER PKs, `saved`, `owner` strings) until a migrated household schema exists?
- **Context:** `local.db` / `test-init.js` disagree; `personal_transactions` / `bank_*` tables are undeclared.
- **Recommendation:** Yes — freeze `initDB()` as canonical; treat other schemas as dead. Then plan Users/Households migration (not Phase 0).
- **Status:** **DECIDED** (2026-11-06, Rui) — Não há dados reais em `data/finance.db` que não existam nos extratos. O esquema novo é criado do zero com migrações (A4a/A4b) e os dados são reimportados; não há migração de dados antigos.
- **Blocks:** DB-001, DB-002

---

## DB-D02 — Migration tool

- **Question:** Stay on ad-hoc `CREATE IF NOT EXISTS` or adopt a migrator (Drizzle, Prisma, raw SQL in `migrations/`)?
- **Recommendation:** `migrations/*.sql` applied by a small `scripts/migrate.ts` — fewer new ORMs. Decision can wait until first schema change after freeze.
- **Status:** **DECIDED** (2026-11-13, implementado na A4a conforme a proposta aprovada na Tarefa 0) — `migrations/NNNN_nome.up.sql` + `.down.sql` opcional, aplicados por `lib/migrate.ts` (transação por versão, checksum, backup antes de migrar/reverter). Sem ORM.
- **Nota A4b (2026-11-13):** `0003_ledger` cria tabelas novas por agregado em vez de alterar as antigas (DB-D01: não há dados reais a migrar). As tabelas antigas ficam na BD sem uso e serão removidas numa migração própria, com backup e reversão.

---

## DB-D03 — Database engine

- **Question:** Keep SQLite/libsql file vs Turso vs Postgres.
- **Context:** Product is a local Ubuntu household OS (`setup-ubuntu.sh`).
- **Recommendation:** Stay on file SQLite until there is a second machine / remote backup requirement.
- **Status:** **PENDING**

---

## OB-D01 — Open Banking vendor

- **Question:** Enable Banking (partially wired, committed key) vs GoCardless/Nordigen (unused lib) vs neither (CSV only)?
- **Context:** Two incomplete stacks; placeholder ASPSP ids; loca.lt redirect.
- **Recommendation:** Pick **one**. Do not keep both libs. If Enable Banking key is burned, budget a new application registration.
- **Status:** **DIRECTION DECIDED** (2026-11-17, Rui) — Rui quer ligação direta a ABANCA, ActivoBank, Revolut, Pluxee, XTB e OKX, com conectores plugáveis. Análise em `docs/CONECTORES.md`: bancos via Enable Banking (gratuito para uso pessoal; GoCardless fechou registos), OKX com chave só de leitura, Pluxee e XTB por ficheiro (sem API). Ordem escolhida: **ficheiros primeiro (fase B), depois ligações (fase D: D0 cofre de segredos + interface de conectores, D1 Enable Banking, D2 OKX, D3 XTB por ficheiro)**. A confirmação final de usar o Enable Banking fica para o início da D1. **Atualização 2026-12-05 (Rui):** as ligações diretas passam a ser a via principal; Enable Banking confirmado para ActivoBank, ABANCA e Revolut (falta confirmar que aparecem na lista PT). B1c (PDF ActivoBank) fundida como plano B e para histórico antigo. Avança D0 já.
- **Blocks:** OB-001

---

## OB-D02 — Bank identity mapping

- **Question:** How do AIS accounts map to Finance OS accounts (Rui Activobank, Ana Abanca, joint Abanca)?
- **Context:** Callback forces `owner='rui'` and `account_id=1`.
- **Status:** **PENDING**

---

## PROV-D01 — Which investment venues to automate first

- **Question:** Of XTB, IBKR, Bybit, Binance, Trading212, PPR, PoupeUp — which get real adapters vs stay manual?
- **Context:** Settings UI lists XTB/IBKR/Bybit/Binance/T212. Seed has XTB, IBKR, Bybit, PPR, PoupeUp. **Revolut, OKX, Exodus, Kraken have zero code.**
- **Recommendation:** Manual remain default. First adapter = whichever venue the household actually uses weekly (likely Bybit or XTB given seed). Do **not** build unused venues.
- **Status:** **PENDING**

---

## AI-D01 — Anthropic data sharing

- **Question:** Is sending merchant-level transactions to Anthropic acceptable for this household?
- **Context:** Current Advisor does exactly that, unauthenticated. Target forbids raw DB → LLM.
- **Options:** Disable AI until Gateway exists / allow aggregates only / allow raw descriptions with explicit consent.
- **Recommendation:** Disable public exposure immediately (auth); then aggregates-only default.
- **Status:** **DECIDED (provisório)** (2026-11-06, Rui) — AI Advisor desligado na A2 até à fase D2.
- **Blocks:** AI-001

---

## AI-D02 — Model product

- **Question:** Keep `@anthropic-ai/sdk` + `claude-sonnet-4-20250514` vs a model gateway that can switch providers.
- **Recommendation:** Keep Anthropic; add Gateway interface internally so the model is swappable later.
- **Status:** **PENDING**

---

## TRD-D01 — Trading OS relationship

- **Question:** Does a Trading OS already exist in another repo, and what aggregate payload should Finance OS accept?
- **Context:** This repo has only mock Trade UI. No shared schema.
- **Recommendation:** Do not embed a trading engine here. Define a one-page JSON contract when Trading OS is ready.
- **Status:** **PENDING**
- **Blocks:** TRD-001

---

## UX-D01 — Person-named routes

- **Question:** Keep `/rui` `/ana` as permanent UX or treat as aliases after Users exist?
- **Recommendation:** Aliases. Matches preserve-then-refactor.
- **Status:** **PENDING**

---

## UX-D02 — Duplicate screens

- **Question:** Delete `/investments`, `/lumeu`, `/finance` after confirming unused?
- **Recommendation:** Yes after AUTH freeze; sidebar already uses `/investimentos` and `/business/lumeu`.
- **Status:** **DECIDED** (2026-11-06, Rui) — Esconder LUMEU / Condomínio / Trade do menu na A2; voltam mais tarde. Duplicados (`/investments`, `/lumeu`, `/finance`) podem ser removidos.
- **Blocks:** LEG-001 (non-destructive until approved)

---

## REL-D01 — `test-init.js` and missing `scripts/init-db.ts`

- **Question:** Replace `db:init` with a call to `initDB()` and retire `test-init.js`?
- **Recommendation:** Yes. Smallest correctness fix after DB-D01.
- **Status:** **PENDING**
- **Blocks:** DB-003

---

## OPS-D01 — Exposure model

- **Question:** Is this app allowed to bind beyond localhost? Current setup mentions Ubuntu desktop + `local.lt` for PSD2.
- **Recommendation:** Localhost only until Auth + secret rotation. PSD2 redirect via a controlled HTTPS domain, not a random tunnel name in source.
- **Status:** **DECIDED** (2026-11-06, Rui) — PC do Rui, rede de casa (LAN). Sem exposição à internet nem túneis. Até haver autenticação (A3), a app corre só em localhost.
