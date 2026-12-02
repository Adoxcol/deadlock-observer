# Deadlock Observer

This repository is independent of the PUG platform. Keep it runnable without a web server, database, Redis or Discord.

- Read README.md and docs/OBSERVER.md before changing spectator behavior.
- Preserve player guards, telemetry delay checks, secret redaction and recording compatibility.
- Do not invent Deadlock API capabilities. Record verified evidence in docs/API_FEASIBILITY.md; keep unverified camera behavior labelled.
- No Valve artwork, audio or fonts in the repository. Preserve MIT attribution.
- TypeScript strict; avoid dependencies without a clear need.
- Run npm run typecheck, npm test and npm run build before finishing changes.
- Never commit settings, secrets or real recordings.
