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

## AERA Media — редакционные skills

Десять проектных навыков AERA: `aera-story-lab`, `aera-research-desk`,
`aera-postcraft`, `aera-blind-edit`, `aera-commercial-proof`,
`aera-magi-director`, `aera-content-ops`, `aera-content-cycle`,
`aera-carousel-engine`, `aera-cinema-engine`.

Использовать только для редакционных задач. Обязателен цикл критика → правка → повторная проверка каждого ID.
По умолчанию не более трёх раундов за запуск; нерешённое — HOLD, без автоматического расхода или публикации.
Запуск: `/aera-content-cycle <workbook> <ID или диапазон> <задача>`.
Никаких hooks, runtime или изменений действующего контент-плана.

Перед редакционной задачей прочитать [MEDIA_BIBLE](../../docs/media/MEDIA_BIBLE.md)
и четыре связанных руководства. Контекст объясняет цели и границы, Skills —
метод, актуальный Excel — конкретные материалы. Не заменять книгу сводкой.

## AERA Media — модель и маршрутизация

Десять read-only рабочих агентов в `.claude/agents/aera-media-*.md` закреплены
на `claude-sonnet-5-5`; `aera-media-final-acceptance` — `claude-opus-5-5`.
Вызовы и фактические модели проверять по [PRODUCTION_PROTOCOL](../../docs/media/PRODUCTION_PROTOCOL.md),
не переопределять глобальную модель. Реестр предпочтений и release gate — там же.

Карусели: aera-carousel-engine. Все видео: aera-cinema-engine, обязательный
динамический монтаж. Подробный разбор источников в docs/media/REFERENCE_STUDY.md.

## Optional Higgsfield P01 author methods

Four AERA routing adapters (not wholesale automatic installation of upstream
triggers): `higgsfield-prompt-engine`, `higgsfield-acting-skill`,
`higgsfield-fight-scene`, `anamorphic-look`. Exact author originals,
source hashes and attribution are in [vendor/higgsfield-p01](../../docs/media/vendor/higgsfield-p01/README.md).
License for redistribution not identified; internal private use only.
Read PRODUCTION_PROTOCOL §9.3 for positive/negative activation and examples.
The fight archive is inert; the adapter handles only fictional screen
staging. No scripts, hooks, plugins or new tool permissions installed.

## Active static operations

Read [STATIC_MEDIA_OPERATIONS](../../docs/media/STATIC_MEDIA_OPERATIONS.md) before static production or scheduling. It defines required tool fallback, free image generation, exact V7 Moscow-time snapshot, video hold and actual scheduled-task setup. Existing creative Skills and acceptance/gate remain in force.

## 29.11.2026 — C15–C17 и Instagram Agent Skills

[Разбор C15–C17](../../docs/media/CAROUSEL_REFERENCE_STUDY_C15_C17.md): 8+9 статических изображений и 5 MP4 (14 проверенных кадров); C17 — особо отмеченный владельцем референс, S2 motion reveal. Применять типографический справочник только когда список действительно полезен, конкретную визуализацию функции/результата для техтем, смысловое движение только когда добавляет информацию. Не копировать чужой дизайн, CTA, логотипы, обманчивые обещания. Все 13 оригинальных Instagram Skills из точного репозитория MIT доступны под docs/media/vendor/instagram-agent-skill/original, подключены только через aera-instagram-methods. aera-motion-carousel — собственный адаптер наблюдаемой механики, оригинал автора C17 пока не получен. Не запускать vendor code, не устанавливать plugin автоматически, не применять все Skills одновременно; AERA правила, настоящая бесплатная генерация, действующий gate, Daily Cadence и бюджет имеют приоритет.
