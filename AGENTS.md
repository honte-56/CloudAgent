# Repository guidance

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.

## Local deployment

When deploying changes from this checkout on a host running `cloudcli.service` (especially from inside an active CloudAgent chat or terminal session), run `npm run deploy:idle` (or `npm run deploy:idle -- --pull` to fast-forward `main` first). It publishes the frontend immediately and queues a detached `systemd-run --user` watcher that restarts and verifies `cloudcli.service` only after all active sessions become idle, avoiding interrupting active turns. Use `npm run deploy:idle -- --status` for a read-only deployment and idle status check.
