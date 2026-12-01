-- ============================================================
-- 060_broadcast_delivery_tracking
--
-- Aligns broadcast delivery tracking, webhook error persistence,
-- contact deliverability flags, and out-of-order status parking
-- with Meta's WhatsApp Cloud API.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- 1. Structured Meta failure columns on broadcast_recipients
ALTER TABLE broadcast_recipients
  ADD COLUMN IF NOT EXISTS error_code INTEGER,
  ADD COLUMN IF NOT EXISTS error_title TEXT,
  ADD COLUMN IF NOT EXISTS error_details TEXT;

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_broadcast_error_code
  ON broadcast_recipients (broadcast_id, error_code)
  WHERE error_code IS NOT NULL;

COMMENT ON COLUMN broadcast_recipients.error_code IS
  'Meta numeric error code from immediate API response or failed status webhook (e.g. 130429, 131026, 131049, 130472).';

-- 2. Contact deliverability status (updated by failed delivery webhooks)
ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS deliverability_status TEXT NOT NULL DEFAULT 'valid'
    CHECK (deliverability_status IN ('valid', 'undeliverable', 'ecosystem_throttled')),
  ADD COLUMN IF NOT EXISTS deliverability_error_code INTEGER,
  ADD COLUMN IF NOT EXISTS deliverability_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contacts_account_deliverability
  ON contacts (account_id, deliverability_status);

COMMENT ON COLUMN contacts.deliverability_status IS
  'Deliverability flag derived from Meta status webhooks: undeliverable (131026), ecosystem_throttled (131049), or valid.';

-- 3. Early broadcast status parking (mirrors pending_message_statuses from 054)
--    When Meta delivers a status/failure webhook before the sender writes
--    whatsapp_message_id onto broadcast_recipients, we park it here and
--    replay it atomically in the BEFORE trigger below as soon as wamid lands.
CREATE TABLE IF NOT EXISTS pending_broadcast_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID REFERENCES accounts(id) ON DELETE CASCADE,
  wamid TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code INTEGER,
  error_title TEXT,
  error_details TEXT,
  error_message TEXT,
  occurred_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pending_broadcast_statuses_wamid_status_key
    UNIQUE (wamid, status)
);

CREATE INDEX IF NOT EXISTS idx_pending_broadcast_statuses_created_at
  ON pending_broadcast_statuses (created_at);

ALTER TABLE pending_broadcast_statuses ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE pending_broadcast_statuses FROM anon, authenticated;

-- 4. Trigger to replay any parked webhook statuses the moment whatsapp_message_id
--    is stamped onto broadcast_recipients. Runs BEFORE INSERT OR UPDATE so the
--    final status lands in one write and broadcast_recipients_aggregate adjusts
--    broadcasts.* counts cleanly in a single pass.
CREATE OR REPLACE FUNCTION public.apply_pending_broadcast_statuses_trigger()
RETURNS TRIGGER AS $$
DECLARE
  rec RECORD;
  v_rank INTEGER := 0;
  v_best_rank INTEGER := 0;
  v_best_status TEXT := NEW.status;
  v_has_failed BOOLEAN := FALSE;
  v_fail_code INTEGER;
  v_fail_title TEXT;
  v_fail_details TEXT;
  v_fail_message TEXT;
  v_sent_at TIMESTAMPTZ := NEW.sent_at;
  v_delivered_at TIMESTAMPTZ := NEW.delivered_at;
  v_read_at TIMESTAMPTZ := NEW.read_at;
BEGIN
  IF NEW.whatsapp_message_id IS NULL OR NEW.whatsapp_message_id = '' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.whatsapp_message_id IS NOT DISTINCT FROM NEW.whatsapp_message_id THEN
    RETURN NEW;
  END IF;

  -- Determine starting rank from NEW.status
  v_best_rank := CASE NEW.status
    WHEN 'pending' THEN 0
    WHEN 'sent' THEN 1
    WHEN 'delivered' THEN 2
    WHEN 'read' THEN 3
    WHEN 'replied' THEN 4
    ELSE -1
  END;

  IF v_best_rank < 0 THEN
    -- Already failed; just discard parked rows for this wamid if any.
    DELETE FROM public.pending_broadcast_statuses WHERE wamid = NEW.whatsapp_message_id;
    RETURN NEW;
  END IF;

  FOR rec IN
    SELECT status, error_code, error_title, error_details, error_message, occurred_at
    FROM public.pending_broadcast_statuses
    WHERE wamid = NEW.whatsapp_message_id
  LOOP
    IF rec.status = 'failed' THEN
      v_has_failed := TRUE;
      v_fail_code := rec.error_code;
      v_fail_title := rec.error_title;
      v_fail_details := rec.error_details;
      v_fail_message := rec.error_message;
    ELSE
      v_rank := CASE rec.status
        WHEN 'sent' THEN 1
        WHEN 'delivered' THEN 2
        WHEN 'read' THEN 3
        WHEN 'replied' THEN 4
        ELSE -1
      END;
      IF rec.status = 'sent' AND rec.occurred_at IS NOT NULL THEN
        v_sent_at := COALESCE(v_sent_at, rec.occurred_at);
      ELSIF rec.status = 'delivered' AND rec.occurred_at IS NOT NULL THEN
        v_delivered_at := COALESCE(v_delivered_at, rec.occurred_at);
      ELSIF rec.status = 'read' AND rec.occurred_at IS NOT NULL THEN
        v_read_at := COALESCE(v_read_at, rec.occurred_at);
      END IF;
      IF v_rank > v_best_rank THEN
        v_best_rank := v_rank;
        v_best_status := rec.status;
      END IF;
    END IF;
  END LOOP;

  NEW.sent_at := v_sent_at;
  NEW.delivered_at := v_delivered_at;
  NEW.read_at := v_read_at;

  -- Only transition to 'failed' if message never reached delivered/read/replied (rank <= 1)
  IF v_has_failed AND v_best_rank <= 1 THEN
    NEW.status := 'failed';
    NEW.error_code := COALESCE(v_fail_code, NEW.error_code);
    NEW.error_title := COALESCE(v_fail_title, NEW.error_title);
    NEW.error_details := COALESCE(v_fail_details, NEW.error_details);
    NEW.error_message := COALESCE(v_fail_message, NEW.error_message);

    IF NEW.contact_id IS NOT NULL AND v_fail_code IN (131026, 131049) THEN
      UPDATE public.contacts
      SET deliverability_status = CASE
            WHEN v_fail_code = 131026 THEN 'undeliverable'
            ELSE 'ecosystem_throttled'
          END,
          deliverability_error_code = v_fail_code,
          deliverability_updated_at = NOW()
      WHERE id = NEW.contact_id;
    END IF;
  ELSIF v_best_status IS DISTINCT FROM NEW.status THEN
    NEW.status := v_best_status;
  END IF;

  DELETE FROM public.pending_broadcast_statuses WHERE wamid = NEW.whatsapp_message_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS apply_pending_broadcast_statuses ON broadcast_recipients;
CREATE TRIGGER apply_pending_broadcast_statuses
BEFORE INSERT OR UPDATE OF whatsapp_message_id ON broadcast_recipients
FOR EACH ROW EXECUTE FUNCTION public.apply_pending_broadcast_statuses_trigger();
