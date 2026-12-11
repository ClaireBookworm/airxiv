-- AI-RXIV Migration 0009: Pass-13 Generation-Pinned Reclaims

-- Add monotonic revision counter to r2_reclaims so an in-flight reclaim worker can never
-- delete or consume a concurrently extended settlement deadline or upgraded refund!
ALTER TABLE r2_reclaims ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
