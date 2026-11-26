-- One-shot production operation. Execute as one D1 batch before deploying
-- gateway code that creates Apple login identities. The approved helper exists
-- only inside this operation and is renamed to the canonical table before the
-- batch commits.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE login_identities_ios_rebuild (
  provider TEXT NOT NULL CHECK(provider IN ('google','apple')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  provider_credential_encrypted TEXT,
  CHECK(provider_credential_encrypted IS NULL OR
    (provider='apple' AND length(provider_credential_encrypted) BETWEEN 1 AND 32768)),
  PRIMARY KEY(provider,issuer,subject)
);

-- Refuse an already-upgraded or otherwise unexpected source definition. This
-- prevents a repeated operation from discarding Apple revocation credentials.
INSERT INTO login_identities_ios_rebuild (
  provider, issuer, subject, user_id, created_at, provider_credential_encrypted
)
SELECT NULL, '', '', '', 0, NULL
WHERE NOT (
  (SELECT COUNT(*) FROM pragma_table_info('login_identities')) = 5
  AND (SELECT COUNT(*) FROM pragma_table_info('login_identities')
    WHERE name='provider' AND upper(type)='TEXT' AND "notnull"=1 AND pk=1) = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('login_identities')
    WHERE name='issuer' AND upper(type)='TEXT' AND "notnull"=1 AND pk=2) = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('login_identities')
    WHERE name='subject' AND upper(type)='TEXT' AND "notnull"=1 AND pk=3) = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('login_identities')
    WHERE name='user_id' AND upper(type)='TEXT' AND "notnull"=1 AND pk=0) = 1
  AND (SELECT COUNT(*) FROM pragma_table_info('login_identities')
    WHERE name='created_at' AND upper(type)='INTEGER' AND "notnull"=1 AND pk=0) = 1
  AND (SELECT COUNT(*) FROM sqlite_schema
    WHERE type='table' AND name='login_identities'
      AND instr(lower(replace(sql,' ','')), 'check(provider=''google'')') > 0) = 1
  AND (SELECT COUNT(*) FROM pragma_foreign_key_list('login_identities')) = 1
  AND (SELECT COUNT(*) FROM pragma_foreign_key_list('login_identities')
    WHERE "table"='users' AND "from"='user_id' AND "to"='id'
      AND on_update='NO ACTION' AND on_delete='NO ACTION') = 1
  AND (SELECT COUNT(*) FROM sqlite_schema
    WHERE type='index' AND tbl_name='login_identities' AND name='login_identity_user') = 1
  AND (SELECT COUNT(*) FROM pragma_index_info('login_identity_user')
    WHERE seqno=0 AND cid>=0 AND name='user_id') = 1
  AND (SELECT COUNT(*) FROM pragma_index_info('login_identity_user')) = 1
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_schema
    WHERE tbl_name='login_identities' AND type IN ('index','trigger')
      AND name NOT IN ('login_identity_user','sqlite_autoindex_login_identities_1')
  )
);

-- This owner has no inbound foreign keys. Refuse an unexpected relationship
-- from another table in the shared database before dropping the source table.
INSERT INTO login_identities_ios_rebuild (
  provider, issuer, subject, user_id, created_at, provider_credential_encrypted
)
WITH candidate_owners AS MATERIALIZED (
  SELECT name FROM sqlite_schema
  WHERE type='table' AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('login_identities','login_identities_ios_rebuild','_cf_KV')
)
SELECT NULL, '', '', '', 0, NULL
WHERE EXISTS (
  SELECT 1 FROM candidate_owners owner, pragma_foreign_key_list(owner.name) relation
  WHERE relation."table"='login_identities'
);

INSERT INTO login_identities_ios_rebuild (
  provider, issuer, subject, user_id, created_at, provider_credential_encrypted
)
SELECT provider, issuer, subject, user_id, created_at, NULL
FROM login_identities;

-- Fail the batch through the helper's NOT NULL constraint if row count or any
-- identity key, relationship or creation timestamp differs after the copy.
INSERT INTO login_identities_ios_rebuild (
  provider, issuer, subject, user_id, created_at, provider_credential_encrypted
)
SELECT NULL, '', '', '', 0, NULL
WHERE
  (SELECT COUNT(*) FROM login_identities)
    <> (SELECT COUNT(*) FROM login_identities_ios_rebuild)
  OR EXISTS (
    SELECT provider, issuer, subject, user_id, created_at FROM login_identities
    EXCEPT
    SELECT provider, issuer, subject, user_id, created_at FROM login_identities_ios_rebuild
  )
  OR EXISTS (
    SELECT provider, issuer, subject, user_id, created_at FROM login_identities_ios_rebuild
    EXCEPT
    SELECT provider, issuer, subject, user_id, created_at FROM login_identities
  );

DROP TABLE login_identities;
ALTER TABLE login_identities_ios_rebuild RENAME TO login_identities;
CREATE INDEX login_identity_user ON login_identities(user_id);

PRAGMA foreign_key_check;
PRAGMA quick_check;
