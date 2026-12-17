-- Stop all old application instances and other writers before this migration.
-- Existing rows may contain encrypted values and cannot be treated as plaintext.
-- MySQL 8 enforces the CHECK before either column is renamed. If it fails, do
-- not discard the old data: inspect the failed migration and retain its keys.
CREATE TABLE `_deployment_plaintext_preflight` (
    `existing_secrets` TINYINT NOT NULL,
    CONSTRAINT `deployment_plaintext_requires_empty_secrets` CHECK (`existing_secrets` = 0) ENFORCED
);

INSERT INTO `_deployment_plaintext_preflight` (`existing_secrets`)
SELECT EXISTS(SELECT 1 FROM `server_secrets`) OR EXISTS(SELECT 1 FROM `deployment_secrets`);

DROP TABLE `_deployment_plaintext_preflight`;

ALTER TABLE `server_secrets` CHANGE COLUMN `ciphertext` `value` MEDIUMTEXT NOT NULL;
ALTER TABLE `deployment_secrets` CHANGE COLUMN `ciphertext` `value` MEDIUMTEXT NOT NULL;
