# Project skills

| Skill / agent                                                           | Source                                                                                                                                                  | License                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `aera-telegram-bot`                                                     | AERA (this repository)                                                                                                                                  | —                                                  |
| `tg-rich-messages`, `tg-rich-digest`, `tg-rich-streaming`               | [serejaris/telegram-skills](https://github.com/serejaris/telegram-skills) @ `30353ba` (python tests removed)                                            | MIT, `_licenses/serejaris-telegram-skills.LICENSE` |
| `telegram-bot`, `telegram-mini-app`, agent `telegram-security-reviewer` | [daniilganiev/telegram-dev](https://github.com/daniilganiev/telegram-dev) @ `9facb10` (skills only; its hooks, TON and payment skills are not vendored) | MIT, `_licenses/daniilganiev-telegram-dev.LICENSE` |

Third-party skills were reviewed before vendoring: their scripts contact only
`api.telegram.org`, read the bot token from an environment variable, run no shell commands and
send no data elsewhere. Re-review the diff when updating them.

## everything-claude-code (selected skills)

From [affaan-m/everything-claude-code](https://github.com/affaan-m/everything-claude-code) @ `ef648e0`,
MIT, `_licenses/affaan-m-everything-claude-code.LICENSE`. Renamed with an `ecc-` prefix so they
never shadow built-in commands such as `/security-review`; content is otherwise unchanged:
`ecc-tdd-workflow`, `ecc-verification-loop`, `ecc-security-review`, `ecc-api-design`,
`ecc-backend-patterns`, `ecc-postgres-patterns`, `ecc-docker-patterns`, `ecc-search-first`.

Deliberately **not** installed:

- the ECC plugin itself: it registers 24 hooks (every tool call, every stop, session memory,
  cost tracking, an edit gate) that would change agent behaviour in this repository;
- `security-scan` (needs a global npm package and an Anthropic API key);
- `coding-standards` (conflicts with the style rules in `AGENTS.md`);
- the remaining ~280 skills (other stacks or unrelated domains).

Repository rules in `AGENTS.md` and `.ai/rules.md` take precedence over any skill.

## Design skills and hook (everything-claude-code)

Added on request for UI/UX work, from the same ECC commit and license: `ecc-frontend-design-direction`,
`ecc-design-system`, `ecc-accessibility`, `ecc-frontend-a11y`, and the read-only
`design-quality-check` PostToolUse hook (`.claude/hooks/ecc-design-quality-check.cjs`, wired by
`.claude/hooks/design-check.cjs` in `.claude/settings.json`). The hook only reads the edited
frontend file and returns a design checklist; it makes no network calls and changes nothing.

## Launch videos (brag-slim)

`brag-slim` from [latent-spaces/brag](https://github.com/latent-spaces/brag) @ `8531ccb`, MIT,
`_licenses/latent-spaces-brag.LICENSE`, content unchanged. It is a single instruction file: no
scripts, no network calls, no bundled assets. Deliberately **not** installed: the full `/brag`
skill (it runs the third-party Hyperframes CLI through `npx` and bundles ~110 MB of music and
sound effects whose license the repo itself asks to verify). Output goes to `brag-output/`,
which stays out of git.

## Marketing skills (coreyhaines31/marketingskills)

`copywriting` and `social` from [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills)
@ `2bf95ed`, installed with `npx skills add … --agent claude-code` (hashes in `skills-lock.json`), content unchanged.
The requested `social-content` skill was renamed upstream to `social`. Reviewed: instruction files and references
only, no scripts; `social` reads `.claude/product-marketing.md` for AERA context.

## AERA content factory (this repository)

`aera-content-factory`, `aera-trend-radar`, `aera-meme-lab`, `aera-visual-studio`, `aera-series-production`,
`aera-publisher`, `aera-analytics` and agents `feed-scanner`, `trend-hunter`, `news-verifier`, `meme-researcher`,
`comedy-writer`, `anti-cringe-reviewer`, `hook-engineer`, `visual-editor`, `video-producer`, `publisher`, `analyst`
form the execution layer (ledger, publishing, metrics) in `.claude/content-factory/`. Since 28.11 the
editorial method is the eight AERA Media skills below; `aera-meme-lab`, `aera-humor-engine` and the meme rules of
`aera-static-editorial` apply only to humor inside an approved material, never as a separate meme quota.

## AERA Media — редакционные skills

Восемь проектных навыков AERA: `aera-story-lab`, `aera-research-desk`,
`aera-postcraft`, `aera-blind-edit`, `aera-commercial-proof`,
`aera-magi-director`, `aera-content-ops`, `aera-content-cycle`.

Использовать только для редакционных задач. Обязателен цикл критика → правка → повторная проверка каждого ID.
По умолчанию не более трёх раундов за запуск; нерешённое — HOLD, без автоматического расхода или публикации.
Запуск: `/aera-content-cycle <workbook> <ID или диапазон> <задача>`.
Никаких hooks, runtime или изменений действующего контент-плана.

Перед редакционной задачей прочитать [MEDIA_BIBLE](../../docs/media/MEDIA_BIBLE.md)
и четыре связанных руководства. Контекст объясняет цели и границы, Skills —
метод, актуальный Excel — конкретные материалы. Не заменять книгу сводкой.
