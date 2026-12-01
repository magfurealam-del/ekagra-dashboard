-- Keep recent-receipt progress reads bounded by batch and status. The worker
-- claim index and invoice-key index do not cover this aggregation pattern.
CREATE INDEX IF NOT EXISTS mis_gateway_jobs_batch_status_id_idx
  ON mis_internal.mis_gateway_jobs (batch_id, status, id);
