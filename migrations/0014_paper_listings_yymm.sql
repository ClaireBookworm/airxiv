-- AI-RXIV Migration 0014: Add paper_listings.yymm + idx_pl_subj_yymm for existing DBs that applied earlier 0011 (pure fast DDL)

ALTER TABLE paper_listings ADD COLUMN yymm TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pl_subj_yymm ON paper_listings(subject, yymm DESC, announced_date DESC, paper_id DESC);
