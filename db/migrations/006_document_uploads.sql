-- 006: resume and job-description uploads. Records who uploaded each candidate
-- document, keeps the text extracted from job-description files, and indexes
-- the lookups the app makes (per candidate / per job, and the retention sweep).
ALTER TABLE candidate_documents ADD COLUMN IF NOT EXISTS uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS extracted_text TEXT;
CREATE INDEX IF NOT EXISTS idx_candidate_documents_candidate ON candidate_documents (candidate_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_candidate_documents_expiry ON candidate_documents (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_job_documents_job ON job_documents (job_id, created_at DESC);
