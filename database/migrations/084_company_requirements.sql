-- Requirement notes for a company (Flow 8 addition). Super Admin only; never shown to the Company Admin.
-- An entry has notes (sanitised HTML), a type and a title. Its files are separate rows, each with its own
-- uploader and upload time. Pasted images in the notes are stored as files of the entry.

CREATE TABLE IF NOT EXISTS company_requirements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('general', 'ui_explanation', 'design', 'technical')),
  title TEXT NOT NULL DEFAULT '',
  notes_html TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  edited_by TEXT,
  edited_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS company_requirements_tenant_idx ON company_requirements (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS company_requirement_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requirement_id UUID NOT NULL REFERENCES company_requirements(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  content BYTEA NOT NULL,
  uploaded_by TEXT NOT NULL DEFAULT '',
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS company_requirement_files_req_idx ON company_requirement_files (requirement_id);
