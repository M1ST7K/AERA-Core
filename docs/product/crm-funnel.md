# CRM-воронка по реальным этапам

ТЗ 8 продолжает canonical CRM funnel, уже введённый в #203. Этот документ фиксирует модель **до** corrective implementation, чтобы не менять смысл метрик по ходу кода.

## Persistence и источник истории

Новой таблицы и новой SQL-миграции не требуется. Источник остаётся один:

- `CanonicalRecord.attributes.funnelStage` — последний наблюдаемый pipeline/stage;
- `CanonicalRecord.attributes.stageHistory` — bounded история реально наблюдённых переходов;
- `Connection.config.pipelineCatalog` — non-secret provider catalog, когда коннектор умеет получить стабильные pipeline/stage IDs, названия, порядок и semantic state.

История остаётся `observed`: AERA не восстанавливает переходы до момента начала наблюдения и не выдаёт их за provider history. Если API источника не отдаёт исторические transitions, ограничение `OBSERVED_HISTORY_ONLY` обязательно остаётся в projection.

## Projection model corrective ТЗ 8

### Period и baseline

`GET /workspaces/:workspaceId/analytics/crm-funnel` должен использовать тот же period parser, что и остальные analytics endpoints:

- `period` — текущий выбранный аналитический интервал;
- `comparison` — baseline интервал из существующего `parsePeriods`.

Это исключает отдельный скрытый «30 дней» или другой invented threshold внутри funnel API.

### Conversion для stage-drop signal

Fixed правило `conversion < 50%` из #203 удаляется.

Для соседних stages с известным order строится observed cohort отдельно для `period` и `comparison`:

1. denominator — уникальные сделки, для которых `fromStage` впервые наблюдался внутри соответствующего интервала;
2. numerator — сделки этого же cohort, у которых после этого наблюдения и не позже конца интервала наблюдался `toStage`;
3. conversion = numerator / denominator;
4. signal возможен только когда оба периода имеют достаточный observed cohort (минимум 10 сделок в denominator, сохраняя уже применённый sample guard #203);
5. `STAGE_DROP` возникает, когда current conversion ниже baseline conversion. В сигнале возвращаются counts, обе conversion и delta percentage points.

Никакой дополнительный бизнес-threshold не придумывается: baseline и sample guard полностью объясняют условие.

### Вклад рекламного канала в каждый этап

Pipeline-level current-channel breakdown из #203 сохраняется ради обратной совместимости, но не считается ответом на ТЗ 8.

Для каждого stage добавляется stage-level direct-UTM projection:

- берутся уникальные сделки, которые **реально достигли** stage по `stageHistory` или текущему `funnelStage`;
- direct channel = нормализованный `utm.source` самой сделки;
- по каждому channel возвращается `reachedCount`;
- stage также возвращает `attributedReachedCount`, чтобы было видно покрытие direct UTM;
- `shareOfAttributedPercent` считается только среди сделок этого stage, у которых channel известен;
- отсутствующий UTM не приписывается «direct/unknown» и не угадывается.

Это именно direct observed contribution, а не multi-touch revenue attribution.

## Pipeline/stage directory

amoCRM catalog уже хранится #203. Для Bitrix24 corrective PR отдельно проверяет, есть ли в текущем connector честный stage catalog/order/semantic state. Если нет, его нужно получать из поддерживаемого Bitrix API и сохранять в тот же non-secret `Connection.config.pipelineCatalog`. Порядок нельзя выводить из названий, raw `STAGE_ID` или статистики переходов.

Если provider catalog недоступен из-за API/permissions, projection обязан вернуть limitation вместо выдуманного порядка.

## Ограничения

- `OBSERVED_HISTORY_ONLY` — переходы известны только с момента наблюдения AERA.
- `STAGE_ORDER_UNAVAILABLE` — provider не дал честный порядок этапов.
- `CHANNEL_ATTRIBUTION_UNAVAILABLE` — для stage нет direct UTM evidence.
- `CURRENCY_MISMATCH` — expected value в разных валютах не смешивается.
- Period conversion не утверждает историческую полноту до начала наблюдения.

## Backward compatibility

Существующие поля pipeline/stage и pipeline-level `channels` не удаляются. Corrective PR расширяет projection period/baseline evidence и stage-level channel contribution без второй CRM-таблицы и без provider-specific логики в semantic layer.
