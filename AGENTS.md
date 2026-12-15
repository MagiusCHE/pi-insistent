# pi-insistent

`@magiusche/pi-insistent` — **Adaptive Persistence for AI Agent**. Estensione Pi 1.10 in TypeScript ESM, caricata direttamente da `index.ts`. Nessun bundle o dipendenza runtime da installare. Commenti, messaggi UI, README e changelog in inglese.

- `index.ts`: `/insistent on|off|status|limit|budget`, flag `--insistent on|off`. Disattivata di default. Non registrare `/persistent`, provider o scorciatoie globali.
- `src/`: a ogni prompt, se attiva, seleziona automaticamente Codex solo per provider, API, endpoint e catalogo compatibili; altrimenti usa le istruzioni portabili. Nessun selettore manuale. Ripristina i vecchi valori `codex` e `adaptive` come `on`, mantenendo limite e budget del ramo. Mai salvare catalogo o credenziali nel progetto o nella sessione.
- Persistent: sulle sole richieste compatibili abilitate, allinea l’effort nel payload al protocollo Codex (`persistent` → `disabled`), inclusi gli aggiornamenti di effort nella conversazione. Non alterare la cronologia, il livello selezionato in Pi, gli altri provider, i permessi, gli strumenti o la configurazione di Pi. Verifica separatamente la parità del protocollo e la qualità del risultato.
- `tests/`: `node --test` con TypeScript nativo, fixture sintetiche e SDK Pi in memoria. Nessuna richiesta a un provider reale.
- Node >=22.19, solo pnpm. `pnpm install`, `pnpm typecheck`, `pnpm test`, `pnpm format:check` / `pnpm format`. Nessun build separato. `pi -e .` per una prova temporanea.
- `tools/`: rilascio come in `pi-session-purge`. Note in `[Unreleased]`. Bump solo con `pnpm release -- --version X.Y.Z` (verifiche, tarball e manifest in `dist/`, nessuna pubblicazione). Dopo il commit, `direnv exec . pnpm release -- --publish` esige un albero pulito e verifica npm, tag e release GitHub. `--publish-only` solo per ripetere una pubblicazione dello stesso commit già verificato. Mai commit, push o pubblicazione senza richiesta esplicita. Git/gh remoti via `direnv exec .`.

> **Aggiornamento automatico**: aggiorna questo file solo quando introduci modifiche importanti, strutturali e durevoli, come nuove librerie, cambi architetturali, nuove convenzioni, comandi/tooling, contratti API o procedure di deploy. Non aggiornarlo per fix ordinari, ritocchi UI, implementazioni banali, dettagli temporanei o cronologia delle attività. Mantieni il file snello e utile alle sessioni future.
