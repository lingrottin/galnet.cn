# Local re-translation harness

`run-local.ts` re-translates the whole archive from the local SQLite database. It is the archive
harness from `GalNet-crawl` (commit `b0f5140`) rebuilt for this repository: eight blocking gates
plus two advisory ones, per-article retry, a rejects archive, and resumable per-month output.

It forces `GALNET_DB=sqlite`. It never reads the cloud database.

## The prompt

`system-prompt.md` is the system prompt, authored by hand. The harness appends the core glossary
block. The user message is built by the harness and contains the batch glossary, the abbreviation
candidates, the articles, and the required JSON shape. How an abbreviation is rendered is policy, so
it lives in the system prompt; the user message only asks the model to report the choice it made.

## Run

```sh
pnpm translate:local -- --dry-run
pnpm translate:local
```

The default model endpoint is CloudBase AI (`hy4-flash`). Both `.env.cloudbase` and `.env` are
loaded, in that order. To use another OpenAI-compatible endpoint:

```sh
GALNET_DB=sqlite node --env-file=.env translate/run-local.ts \
  --base-url https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions \
  --api-key-env QWEN_API_KEY --model qwen3.8-flash
```

Options: `--limit`, `--batch`, `--year`, `--month`, `--attempts`, `--out`, `--prompt`, `--model`,
`--base-url`, `--api-key-env`, `--force`, `--no-resume`, `--dry-run`.

## Output

```text
translation-out/<year>/<month>.json   accepted translations
translation-out/rejects.json          rejected drafts, full text
translation-out/failures.json         articles that exhausted their retries
translation-out/dry-run-batch-1.txt   the prompt for the first batch
```

Nothing is written to the database. Output is gitignored.
