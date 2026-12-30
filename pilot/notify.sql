CREATE INDEX IF NOT EXISTS reviews_notify_due ON reviews(json_extract(state,'$.done_at'))
  WHERE json_extract(state,'$.status')='done' AND json_extract(state,'$.reply_to') IS NOT NULL
    AND json_extract(state,'$.notified_at') IS NULL;
