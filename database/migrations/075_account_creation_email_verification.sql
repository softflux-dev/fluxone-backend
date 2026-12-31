CREATE TABLE account_creation_email_verifications (
  id uuid PRIMARY KEY,
  creator text NOT NULL,
  flow text NOT NULL,
  context text NOT NULL,
  email text NOT NULL,
  otp_hash text NOT NULL,
  sent_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  verified_at timestamptz,
  consumed_at timestamptz,
  UNIQUE (creator, flow)
);
