-- Two-stage study: recognition reviews are logged as 'meaningChoice', cards
-- carry an optional stage, and settings carry an optional promotion threshold.
-- Apply this before deploying the client that writes these values; otherwise
-- uploads of meaningChoice review logs are rejected and the sync batch fails.

alter table public.sync_records
  drop constraint sync_records_review_log_shape,
  add constraint sync_records_review_log_shape
    check (
      table_name <> 'reviewLogs' or (
        jsonb_typeof(payload -> 'cardId') = 'string'
        and char_length(payload ->> 'cardId') between 1 and 160
        and (payload ->> 'rating')::integer between 1 and 4
        and payload ->> 'promptType' in (
          'definition', 'exampleCloze', 'expressionCloze', 'japaneseFallback',
          'meaningChoice'
        )
      )
    ),
  drop constraint sync_records_study_card_shape,
  add constraint sync_records_study_card_shape
    check (
      table_name <> 'studyCards' or (
        payload ->> 'targetType' in ('word', 'expression')
        and jsonb_typeof(payload -> 'targetId') = 'string'
        and char_length(payload ->> 'targetId') between 1 and 160
        and jsonb_typeof(payload -> 'fsrsCardData') = 'object'
        and (
          payload -> 'stage' is null
          or payload ->> 'stage' in ('recognition', 'production')
        )
      )
    ),
  drop constraint sync_records_settings_shape,
  add constraint sync_records_settings_shape
    check (
      table_name <> 'appSettings' or (
        record_id = 'settings'
        and (payload ->> 'desiredRetention')::numeric between 0.80 and 0.97
        and (payload ->> 'masteryStabilityDays')::integer between 14 and 365
        and (
          payload -> 'promotionStabilityDays' is null
          or (payload ->> 'promotionStabilityDays')::integer between 1 and 365
        )
      )
    );
