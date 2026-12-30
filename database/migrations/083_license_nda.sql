-- Enterprise licence documents (Flow 8): the NDA is uploaded with the contract at creation, and both are signed
-- and uploaded when the first milestone is paid. The earlier 'signed' copy is the signed contract.
ALTER TABLE billing_license_files DROP CONSTRAINT IF EXISTS billing_license_files_kind_check;
UPDATE billing_license_files SET kind = 'signed_contract' WHERE kind = 'signed';
ALTER TABLE billing_license_files ADD CONSTRAINT billing_license_files_kind_check
  CHECK (kind IN ('contract', 'nda', 'signed_contract', 'signed_nda'));
