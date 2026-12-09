ALTER TABLE editorial_build ADD COLUMN alignment_input TEXT
  CHECK (alignment_input IS NULL OR (json_valid(alignment_input) AND length(CAST(alignment_input AS BLOB)) <= 4600));
ALTER TABLE editorial_build ADD COLUMN alignment_result TEXT
  CHECK (alignment_result IS NULL OR (json_valid(alignment_result) AND length(CAST(alignment_result AS BLOB)) <= 262144));
