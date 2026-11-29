CREATE TABLE "mail_changes" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "mail_changes_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"account_id" uuid NOT NULL,
	"message_id" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"client_name" text,
	"family" uuid NOT NULL,
	"access_hash" text NOT NULL,
	"refresh_hash" text NOT NULL,
	"access_expires_at" timestamp with time zone NOT NULL,
	"refresh_expires_at" timestamp with time zone NOT NULL,
	"rotated_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_codes" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "user_tokens" ADD CONSTRAINT "user_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_changes_xid_idx" ON "mail_changes" USING btree ("xid","seq");--> statement-breakpoint
CREATE INDEX "mail_changes_at_idx" ON "mail_changes" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_tokens_access_uq" ON "user_tokens" USING btree ("access_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "user_tokens_refresh_uq" ON "user_tokens" USING btree ("refresh_hash");--> statement-breakpoint
CREATE INDEX "user_tokens_user_idx" ON "user_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_tokens_family_idx" ON "user_tokens" USING btree ("family");--> statement-breakpoint
-- Change log for GET /api/v1/mail/changes, filled by statement-level triggers so every write path
-- (sync, the API, agents, the sorter) is covered. Each statement also sends one NOTIFY per
-- account on "mail_changes" (delivered at commit) for the live event stream. Rows for a mailbox
-- that is being removed are skipped.
CREATE FUNCTION mail_changes_log() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  accs text[];
BEGIN
  IF TG_TABLE_NAME = 'messages' AND TG_OP = 'INSERT' THEN
    WITH ins AS (
      INSERT INTO mail_changes (account_id, message_id)
      SELECT n.account_id, n.id FROM new_rows n
      RETURNING account_id
    ) SELECT array_agg(DISTINCT account_id::text) INTO accs FROM ins;
  ELSIF TG_TABLE_NAME = 'messages' AND TG_OP = 'UPDATE' THEN
    WITH ins AS (
      INSERT INTO mail_changes (account_id, message_id)
      SELECT n.account_id, n.id FROM new_rows n JOIN old_rows o ON o.id = n.id
      WHERE (n.seen, n.flagged, n.answered, n.draft, n.keywords, n.tags, n.subject, n.snippet,
             n.has_attachments, n.thread_id)
        IS DISTINCT FROM
            (o.seen, o.flagged, o.answered, o.draft, o.keywords, o.tags, o.subject, o.snippet,
             o.has_attachments, o.thread_id)
      RETURNING account_id
    ) SELECT array_agg(DISTINCT account_id::text) INTO accs FROM ins;
  ELSIF TG_OP = 'INSERT' THEN -- message_folders: added to a folder
    WITH ins AS (
      INSERT INTO mail_changes (account_id, message_id)
      SELECT DISTINCT n.account_id, n.message_id FROM new_rows n
      RETURNING account_id
    ) SELECT array_agg(DISTINCT account_id::text) INTO accs FROM ins;
  ELSE -- DELETE from messages or message_folders
    WITH ins AS (
      INSERT INTO mail_changes (account_id, message_id)
      SELECT DISTINCT o.account_id, o.id_ FROM (
        SELECT account_id, CASE WHEN TG_TABLE_NAME = 'messages' THEN (to_jsonb(r) ->> 'id')::bigint
                                ELSE (to_jsonb(r) ->> 'message_id')::bigint END AS id_
        FROM old_rows r
      ) o
      WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.id = o.account_id)
      RETURNING account_id
    ) SELECT array_agg(DISTINCT account_id::text) INTO accs FROM ins;
  END IF;
  IF accs IS NOT NULL THEN
    PERFORM pg_notify('mail_changes', a) FROM unnest(accs) AS a;
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER mail_changes_messages_ins AFTER INSERT ON messages
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mail_changes_log();
--> statement-breakpoint
CREATE TRIGGER mail_changes_messages_upd AFTER UPDATE ON messages
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mail_changes_log();
--> statement-breakpoint
CREATE TRIGGER mail_changes_messages_del AFTER DELETE ON messages
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION mail_changes_log();
--> statement-breakpoint
CREATE TRIGGER mail_changes_folders_ins AFTER INSERT ON message_folders
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION mail_changes_log();
--> statement-breakpoint
CREATE TRIGGER mail_changes_folders_del AFTER DELETE ON message_folders
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION mail_changes_log();
