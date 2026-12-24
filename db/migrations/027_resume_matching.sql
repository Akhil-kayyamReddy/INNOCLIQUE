-- Leave historical matches and uploads unlabeled.
ALTER TABLE applications ADD COLUMN match_engine text
  CHECK (match_engine IN ('rules','claude','fallback'));
ALTER TABLE candidate_documents ADD COLUMN ocr_pages smallint
  CHECK (ocr_pages BETWEEN 0 AND 6);
