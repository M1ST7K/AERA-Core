# CLAUDE.md

All agent rules live in [AGENTS.md](AGENTS.md) and [.ai/rules.md](.ai/rules.md).

Quick reminders:

- Core packages never import connectors; no provider names in core.
- No secrets in the desktop app; tokens in memory only.
- Unknown is `null` → `—`, never `0`. Expected revenue is never mixed with paid.
- Run `pnpm format:check && pnpm check` before committing.

## AERA Media tasks only

For content tasks, first read [MEDIA_BIBLE](docs/media/MEDIA_BIBLE.md) and its
four linked guides. Then use the project skills in
[.claude/skills](.claude/skills/README.md). Confirm the actual workbook, version,
IDs, approvals and budget. A named attachment is not an accessible file.
If missing, request the actual file; never recreate a second calendar.
These instructions apply to media tasks only; engineering rules still take precedence.
Review every requested content ID, revise concrete defects and review the revised artifact again.
Do not treat self-review as independent acceptance. No automatic publishing, spend, or unrelated code changes.

For static media, follow the editorial-artwork workflow and visual acceptance tests
in [VISUAL_BIBLE](docs/media/VISUAL_BIBLE.md). Default KPI-slide templates are not
acceptable. Review the actual exported image, not merely a prompt or description.

For media tasks, invoke the aera-content-cycle skill even when the user asks
in ordinary language; it is not permission to spend or publish. Route work to
the pinned Sonnet 5.5 project agents for production and corrections, and independent criticism plus final acceptance to two separate Opus 5.5 agents. Follow the executable handoff and
release gate in [PRODUCTION_PROTOCOL](docs/media/PRODUCTION_PROTOCOL.md).
No alias, model fallback, self-approval, or publishing without the existing
authorization and successful gate. Check actual runtime model; missing evidence
means HOLD. Follow the explicit current visual constraints in VISUAL_BIBLE and the mandatory [QUALITY_PROTOCOL](docs/media/QUALITY_PROTOCOL.md): Opus topic and concept PASS before generation, Opus artifact criticism, then separate final Opus acceptance. No owner-rating learning system, no Obsidian access or updates for media tasks. AERA-Core main is the canonical production rule source.

For carousels invoke aera-carousel-engine; for every video invoke
aera-cinema-engine (dynamic editing is a non-negotiable owner requirement).
Both are part of the existing Sonnet production → independent Opus critic → Sonnet corrections → Opus re-review → separate Opus
acceptance workflow, not additional agents. Read REFERENCE_STUDY for actual
source observations; do not copy source assets or claim guaranteed virality.

## Optional author methods (media only)

Four installed P01 adapters: higgsfield-prompt-engine (dramatic structure),
higgsfield-acting-skill (character performance), higgsfield-fight-scene
(approved fictional screen action only), anamorphic-look (intentional
anamorphic look). Apply PRODUCTION_PROTOCOL §9.3 BEFORE reading any of them:
select zero or only the needed method per scene. Do not read the entire
vendor library or activate all four on a content ID. No author skill may
override the existing AERA rules, V7, models, budget, roles or release gate.

## Active static-media operation (owner decision, 2026-11-28)

Before any media task read [STATIC_MEDIA_OPERATIONS](docs/media/STATIC_MEDIA_OPERATIONS.md) and follow its startup checklist as actions, not a summary. Video production is planned to start on 2026-11-30; actual generation and release require working Higgsfield, authorization and the existing gate. Preserve all video IDs/dates. For static posts and permitted comments use Claude in Chrome first, then mandatory Desktop Commander fallback check when the first route fails, with reconciliation before any retry and the same release gate. Generate the main visuals only after the ZERO PHOTO CREDITS pre-generation check in STATIC_MEDIA_OPERATIONS §3.1; code only for supporting charts/text/assembly, not full carousels. On receipt of V7 create/update actual scheduled tasks in the existing scheduler using the exact Moscow-time calendar and verify their IDs, next runs and dry-run. Do not invent dates, duplicate queues, bypass approvals, publish tests or spend. The current workbook and operational permission remain authoritative.

## AI-first editorial scope (owner decision, 2026-11-28)

For static content, the governing editorial topic is artificial intelligence,
with business, CRM and business analytics as its natural context. Read
EDITORIAL_POLICY §1/1.1 before producing an ID. Do not generate generic
psychology, company history or economics content merely because it appears
in the old V7. P01A IKEA effect is explicitly rejected; hold its old topic.
Use the completed AI-first revision of the 72 static topics when the owner supplies that workbook;
preserve IDs, dates, time zone and video/ORIGINALS canon. No silent replacement
of the workbook or publication permissions. AI-first is not a requirement to
mention AERA in every post; distinguish market news from verified product
capabilities. Existing tools, costs, approvals and release gate remain.

## V7 AI-first — готовая редакция статических материалов

Владелец поручил переписать все 72 статических материала. Подготовлен новый файл AERA_Media_Master_Plan_V7_AI-first.xlsx (SHA-256 57237f51af24f4db6bc147ac16a32afaa26d95ddfaaaac7232f09b6877da88b6), 26 листов, 121 ID, 7137 исходных формул без изменений. 36 утренних каруселей (181 послайдовое ТЗ), 36 вечерних одиночных постов; 43 ключа источников, включая внутренние. Даты/слоты МСК и все 49 видео сохранены. Файл передаётся владельцем отдельно; не заявлять доступ к нему по имени. Это единственный кандидат на новую редакцию календаря, не разрешение публикации.

В листе «Посты» написаны полные тексты и короткие версии; «Посты — дизайн» содержит визуальный бриф; «Карусели — слайды» задаёт по ID точный заголовок, текст, композицию, переход и источники каждого слайда. Сначала открыть эти строки, не писать новую карусель с нуля и не менять смысл/формат ради удобства генерации. «AI — источники» — локаторы и ограничения; «AI — редакция» — инструкция запуска. Старый P01A (IKEA) отвергнут: новый P01A «Чат, который открывает CRM», 30.11.2026 10:00 МСК. Аудиты V5/V6 и «Тренды» — архив. Статические задания HOLD до проверки актуальности, claim-by-claim, фактического экспорта, Sonnet/Opus и действующего release gate. Внутренние ссылки/данные не публиковать без допуска. При устаревании новости предложить согласованную замену в исходном слоте, не выдумывать релизы или результаты тестов. Генерация/автоматизация/публикация в этом цикле не запускались. Видео: плановый старт 30.11.2026 при доступном Higgsfield и разрешениях.

## 29.11.2026 — mandatory carousel review and actual scheduled tasks

Read the 29.11 supplement in aera-carousel-engine and STATIC_MEDIA_OPERATIONS §9 before starting static work. P01A supplied five-slide pilot is an editorial anti-example, not a visual template. Do not use the owner's face or character card in carousels; retain approved video canon. Check each topic for current relevance and audience interest before generation and again before release; test the first image without caption, reject interchangeable stock portraits and presentation layouts. Create/update actual scheduled tasks as a required startup deliverable, verify next runs, actual execution context and dry-run, not a textual plan. Preserve authorization, gate, no duplicate publication and zero new image-generation spend. First pilot is not automatically released.

## Действующий ежедневный график — 29.11.2026

Обязателен [DAILY_MEDIA_CADENCE](docs/media/DAILY_MEDIA_CADENCE.md): ежечасно Threads и X — релевантные индивидуальные комментарии; 08:00 сначала актуальность, затем производство; 10:00 карусель; 13:00 ежедневный ролик; 20:00 вторая карусель; 21:00 общий аудит. Обе карусели в Instagram, Telegram, X, Threads. Все часы МСК. Вечерние 17/18 и аудит 20:30 отменены. Вечерние PxxB преобразовать из одиночных постов в карусели по исходным темам, ID и датам. Задачи реально создать и проверить, видео и комментарии исполнять только при технической доступности/допуске. Новый график имеет приоритет над прежними часами/форматами V7; права, budget, gate и канон видео неизменны.

## Carousel references and selective Instagram methods

Read docs/media/CAROUSEL_REFERENCE_STUDY.md and aera-instagram-toolkit when relevant. The exact MIT Instagram Agent Skill upstream is vendored under docs/media/vendor/instagram-agent-skill; do not activate the originals globally or run unaudited Python. CREF03 animated carousel is owner-priority, candidate for a separate validated motion format, not a change to the publication gate or budget. Current DAILY_MEDIA_CADENCE and all existing AERA quality/rights rules take precedence.

## 29.11.2026 — Mandatory Skill Discovery & Execution (owner decision)

Для **каждой** задачи и каждого ID контент-фабрики, включая фото, одиночный пост, текст, подпись, карусель, адаптацию, комментарий, видео, аудит, правку и scheduled task, до выполнения обязательно применить [SKILL_DISCOVERY_PROTOCOL](docs/media/SKILL_DISCOVERY_PROTOCOL.md). Инвентаризировать все реально доступные Skills по метаданным (project, user, plugins, runtime, разрешённые vendor-адаптеры), проверить применимость каждого к текущей задаче и её стадиям, прочитать и фактически применить **все** подходящие разрешённые Skills. Не ограничиваться знакомым списком или одним основным Skill. Повторять отбор при смене задачи/формата, новом ID, существенной правке, смене инструментов и перед допуском. Без доказательства применения или с необъяснённым пропуском — HOLD соответствующего ID/действия. Правило не разрешает глобально активировать vendor, запускать непроверенные скрипты, применять нерелевантные методы, тратить деньги, обходить права или release gate. Проверка метаданных всех Skills не означает чтение всех vendor-файлов или применение всех творческих приёмов одновременно.

## Утверждённый визуальный стандарт каруселей — 29.11.2026

Владелец утвердил AERA Surreal Editorial, см. VISUAL_BIBLE §12 и TASTE_PROFILE. Для каждой карусели использовать оригинальный редакционный фотореалистичный сюрреализм без AI-slop и однотипных метафор. Не добавлять верхнюю плашку/шапку. На каждом слайде слева внизу мелкий полупрозрачный `подробнее в tg - @AeraPlatform`, справа внизу номер вида `1/5` с фактическим индексом и числом слайдов, без подложки и декора. Проверять экспорт, исправлять ошибки до приёмки. Не отменяет проверку всех Skills, тестирование, права, бюджет, расписание, существующий gate и видеоканон.

## 29.11.2026 — обязательная геометрия и анти-AI-slop

Владелец отклонил 4:5 и общий коллаж, назвав результат AI-slop. Утверждённый мастер карусели — строго вертикальный 3:4 (ширина:высота; в формулировке владельца 4:3 по высоте:ширине), исходный позитивный референс 1086×1448. Все страницы одного мастера имеют одинаковое отношение сторон и экспортируются отдельными файлами. Не перестраивать в горизонтальный 4:3, квадрат, 4:5 или коллаж; нативные адаптации площадок — только отдельно при фактической необходимости без изменения мастера. Для утверждённого портрета с металлической картотекой не перерисовывать лицо, свет, фактуру или композицию ради исправления футера. Проверить реальные размеры каждого экспорта. Не добавлять авиационные мотивы, рекламные обещания, лишние подписи, пластиковую ретушь или универсальные декоративные сцены без смыслового основания. Точный футер слева `подробнее в tg - @AeraPlatform`, справа `i/N`. Одобрение референса не означает допуск карусели к публикации.

## 29.11.2026 — ZERO HEADER / NO AI-SLOP: обязательный визуальный стоп-критерий

Повторное прямое решение владельца: **верхняя плашка категорически запрещена на каждом слайде каждой карусели**, включая тесты, черновики, обложки, внутренние страницы и адаптации. Это касается и шапки без подложки: никакого AERA-wordmark, строки AI / CRM / AERO БИЗНЕС, рубрики, номера выпуска, счётчика слайдов сверху, прогресс-линии, бейджей, декоративного masthead. Верх может содержать только смысловой заголовок/текст самой истории или фотографию. Не переносить шапки из старых референсов; это правило имеет приоритет над прежними примерами и сторонними Skills.

Приоритет №1 — отсутствие AI-slop: убедительная постановочная фотография, естественные материалы, физически правдоподобный реквизит, живой свет, один осмысленный абсурд вместо CGI-глянца, одинаковых стоковых портретов или декоративных эффектов. Отклонить слабый визуал даже при красивой вёрстке. Фото создавать генеративной моделью, не заменять рисунком кодом.

На этапе генерации задавать явно: один кадр/один отдельный файл, портрет 3:4 (ширина:высота), NO HEADER, NO LOGO, NO TOP PAGINATION; никаких коллажей, сеток, контакт-листов вместо отдельных экспортов. Для серии из пяти — пять файлов одинакового размера с последовательной нумерацией 1/5–5/5, не пять вариантов обложки. Единственная служебная навигация: слева внизу мелкий полупрозрачный `подробнее в tg - @AeraPlatform`, справа внизу `i/N`, без подложек, линий, рамок, стрелок или иконок.

Обязательная проверка фактических PNG/JPEG: открыть каждый полный кадр и миниатюру; отдельно проверить отсутствие шапки, реальные пропорции, точный микрофутер, типографику, естественность фото и смысловую последовательность. Любая шапка, AI-slop, неверная геометрия, коллаж или неправильный футер — REWORK соответствующего кадра и повторная проверка; при нерешённом дефекте HOLD всей серии для выпуска. Не объявлять PASS по промпту, не публиковать невалидный результат. Независимая критика, Opus, действующий gate, бюджет и расписание остаются неизменными.

## 29.11.2026 — распределение ролей (последнее решение владельца)
Sonnet 5.5 — исполнитель: исследует, создаёт, генерирует, пишет, монтирует, проверяет факты/технические параметры как рабочую операцию и исправляет конкретные замечания. Sonnet не выступает независимым редакционным критиком и не принимает материал. Opus 5.5 — независимая творческая/редакционная критика (aera-media-independent-critic) и отдельная финальная приёмка (aera-media-final-acceptance); обе роли read-only, разные подтверждённые runId. Первичная критика Opus → исправление Sonnet → повторная критика Opus по новой ревизии → отдельная финальная приёмка Opus по тому же хешу. Применяется ко всем форматам, каждому ID, тестам и scheduled tasks. Прежняя схема с Sonnet-критиком отменена. Рабочие агенты Sonnet остаются read-only по конфигурации; родительский оркестратор выполняет разрешённое производство/записи. Без фактического свидетельства моделей и артефактов HOLD. Не менять глобальную модель, права, бюджет, расписание и разрешения; gate проверяет модель критика и обязательные предгенерационные receipts по QUALITY_PROTOCOL, не ослабляя независимость и прочие проверки.


## ZERO PHOTO CREDITS — mandatory owner rule
Обязателен ZERO PHOTO CREDITS из STATIC_MEDIA_OPERATIONS §3.1: до каждой фотооперации подтверждённая стоимость 0 кредитов и 0 дополнительных денежных расходов; Higgsfield только при активном Unlimited для точных параметров и допустимом способе доступа. Не использовать MCP/API/CLI Higgsfield для фото, не тестировать списания, не включать платные опции или fallback; неизвестность → HOLD_PHOTO_ZERO_COST до запроса. Кредиты только для согласованного видео. Sonnet исправляет в этом же бюджете, Opus проверяет evidence.


## Обязательный Cowork и MAGI-2 (последнее решение владельца)
Обязателен [VIDEO_PRODUCTION_PROTOCOL](docs/media/VIDEO_PRODUCTION_PROTOCOL.md): Cowork — единственный основной оркестратор/scheduler, Chrome — веб, Desktop Commander — только технический fallback. Все творческие решения согласует владелец, технические операции Claude выполняет самостоятельно. Видео только MAGI-2: Blender 3D каждого клипа → Opus и владелец → 480p каждого клипа → Opus и владелец → нативный 1080p → проверка и согласованный монтаж/звук → отдельный финальный Opus. Не более 3 попыток суммарно на клип, динамическая экономия кредитов, ZERO PHOTO CREDITS. Встроенный звук/голос, ElevenLabs только при плохой озвучке; никакой сгенерированной музыки, обязательная звуковая режиссура и ANTI-VIDEO-SLOP. Сохранять все материалы, восстанавливаться с последнего подтверждённого этапа. Не считать Opus заменой владельцу.
