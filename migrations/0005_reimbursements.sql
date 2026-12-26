-- JotLedger 0005: reimbursements (route-claim integration).
-- Additive only; 0001-0004 are immutable. transactions.status stays orthogonal to reimbursement_status.

ALTER TABLE transactions ADD COLUMN reimbursable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE transactions ADD COLUMN reimbursement_status TEXT;              -- NULL | 'pending' | 'submitted' | 'reimbursed'
ALTER TABLE transactions ADD COLUMN reimbursement_source TEXT;
ALTER TABLE transactions ADD COLUMN reimbursement_run_id TEXT;
ALTER TABLE transactions ADD COLUMN reimbursement_external_ref TEXT;
ALTER TABLE transactions ADD COLUMN reimbursement_confirmation_source TEXT; -- NULL | 'auto_callback' | 'manual'
ALTER TABLE transactions ADD COLUMN reimbursement_confirmed_at TEXT;        -- ISO-8601 UTC
ALTER TABLE transactions ADD COLUMN reimbursement_confirmed_by TEXT;
ALTER TABLE transactions ADD COLUMN reimbursement_note TEXT;

CREATE INDEX idx_tx_user_reimb ON transactions (user_id, reimbursement_status, reimbursement_run_id);
CREATE UNIQUE INDEX idx_tx_user_reimb_ext_ref ON transactions (user_id, reimbursement_external_ref)
  WHERE reimbursement_external_ref IS NOT NULL;
