# CRM-воронка по реальным этапам

ТЗ 8 продолжает canonical CRM funnel, уже введённый в #203. Этот документ фиксирует модель **до** corrective implementation, чтобы не менять смысл метрик по ходу кода.

## Persistence и источник истории

Новой таблицы и новой SQL-миграции не требуется. Источник остаётся один:

- `CanonicalRecord.attributes.funnelStage` — последний pipeline/stage;
- `CanonicalRecord.attributes.stageHistory` — bounded история переходов;
- `Connection.config.pipelineCatalog` — non-secret provider catalog со стабильными pipeline/stage IDs, названиями, порядком и semantic state, когда provider это отдаёт.

`stageHistory[].evidence` сохраняет происхождение каждой записи:

- `provider` — история получена из native CRM API;
- `observed` — переход зафиксирован AERA при последовательных sync, когда native history недоступна.

AERA не выдумывает pre-rollout history. `OBSERVED_HISTORY_ONLY` применяется только к источникам/сделкам, где provider-native history недоступна; наличие native history не отменяет честное ограничение для остальных источников.

### Bitrix24

Для сделок Bitrix24 native API покрывает и directory, и историю:

- `crm.category.list` с `entityTypeId=2` — воронки;
- `crm.status.list` с `ENTITY_ID=DEAL_STAGE` для default pipeline либо `DEAL_STAGE_<categoryId>` — стадии; provider `SORT` задаёт порядок, `SEMANTICS` / `EXTRA.SEMANTICS` задаёт semantic state;
- `crm.stagehistory.list` с `entityTypeId=2` — native история движения сделок, включая `OWNER_ID`, `CATEGORY_ID`, `STAGE_ID`, `CREATED_TIME` и stage semantic.

Поэтому Bitrix24 corrective implementation должен импортировать доступную native stage history как `evidence: 'provider'`, а не ограничиваться incremental observed history. Если отдельный metadata/history вызов недоступен конкретному webhook/user, остальные сделки не должны ломаться: AERA оставляет observed fallback и limitation вместо выдуманных данных.

## Projection model corrective ТЗ 8

### Period и baseline

`GET /workspaces/:workspaceId/analytics/crm-funnel` использует тот же period parser, что и остальные analytics endpoints:

- `period` — текущий выбранный аналитический интервал;
- `comparison` — baseline интервал из существующего `parsePeriods`.

Это исключает отдельный скрытый «30 дней» или другой invented threshold внутри funnel API.

### Conversion для stage-drop signal

Fixed правило `conversion < 50%` из #203 удаляется.

Для соседних stages с известным order строится cohort отдельно для `period` и `comparison`:

1. denominator — уникальные сделки, для которых `fromStage` впервые зафиксирован внутри соответствующего интервала;
2. numerator — сделки этого же cohort, у которых после этого перехода и не позже конца интервала зафиксирован `toStage`;
3. conversion = numerator / denominator;
4. signal возможен только когда оба периода имеют достаточный cohort — минимум 10 сделок в denominator, сохраняя sample guard #203;
5. `STAGE_DROP` возникает, когда current conversion ниже baseline conversion. В сигнале возвращаются counts, обе conversion и delta percentage points.

Cohort может опираться на `provider` или `observed` transitions; evidence не смешивается с выдуманными переходами. Никакой дополнительный бизнес-threshold не придумывается: baseline и sample guard полностью объясняют условие.

### Вклад рекламного канала в каждый этап

Pipeline-level current-channel breakdown из #203 сохраняется ради обратной совместимости, но не считается ответом на ТЗ 8.

Для каждого stage добавляется stage-level direct-UTM projection:

- берутся уникальные сделки, которые **реально достигли** stage по `stageHistory` или текущему `funnelStage`;
- direct channel = нормализованный `utm.source` самой сделки;
- по каждому channel возвращается `reachedCount`;
- stage также возвращает `attributedReachedCount`, чтобы было видно покрытие direct UTM;
- `shareOfAttributedPercent` считается только среди сделок этого stage, у которых channel известен;
- отсутствующий UTM не приписывается «direct/unknown» и не угадывается.

Это direct observed/provider-backed contribution, а не multi-touch revenue attribution.

## Pipeline/stage directory

amoCRM catalog уже хранится #203. Bitrix24 получает каталог из provider API и сохраняет его в тот же non-secret `Connection.config.pipelineCatalog`. Порядок нельзя выводить из названий, raw `STAGE_ID` или статистики переходов.

Если provider catalog недоступен из-за API/permissions, projection возвращает `STAGE_ORDER_UNAVAILABLE` вместо выдуманного порядка.

## Ограничения

- `OBSERVED_HISTORY_ONLY` — для части данных переходы известны только с момента наблюдения AERA.
- `STAGE_ORDER_UNAVAILABLE` — provider не дал честный порядок этапов.
- `CHANNEL_ATTRIBUTION_UNAVAILABLE` — для stage нет direct UTM evidence.
- `CURRENCY_MISMATCH` — expected value в разных валютах не смешивается.
- Period conversion не утверждает историческую полноту там, где provider history недоступна.

## Backward compatibility

Существующие поля pipeline/stage и pipeline-level `channels` не удаляются. Corrective PR расширяет projection period/baseline evidence и stage-level channel contribution без второй CRM-таблицы и без provider-specific логики в semantic layer.