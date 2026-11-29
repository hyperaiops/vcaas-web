-- CreateTable
CREATE TABLE `workspaces` (
    `id` VARCHAR(64) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `root_path` VARCHAR(255) NOT NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,
    `revision` VARCHAR(64) NULL,
    `owner_id` VARCHAR(64) NULL,

    UNIQUE INDEX `workspaces_root_path_key`(`root_path`),
    INDEX `workspaces_owner`(`owner_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `workspace_ids` (
    `id` VARCHAR(64) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `auth_users` (
    `id` VARCHAR(64) NOT NULL,
    `issuer` VARCHAR(255) NOT NULL,
    `subject` VARCHAR(255) NOT NULL,
    `name` VARCHAR(255) NOT NULL,

    UNIQUE INDEX `auth_users_issuer_subject_key`(`issuer`, `subject`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `auth_sessions` (
    `token_hash` VARCHAR(64) NOT NULL,
    `user_id` VARCHAR(64) NOT NULL,
    `expires_at` BIGINT NOT NULL,
    `id_token` TEXT NOT NULL,

    PRIMARY KEY (`token_hash`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `auth_transactions` (
    `token_hash` VARCHAR(64) NOT NULL,
    `state` VARCHAR(255) NOT NULL,
    `nonce` VARCHAR(255) NOT NULL,
    `verifier` VARCHAR(255) NOT NULL,
    `return_to` VARCHAR(2048) NOT NULL,
    `expires_at` BIGINT NOT NULL,

    PRIMARY KEY (`token_hash`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `auth_sessions` ADD CONSTRAINT `auth_sessions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `auth_users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION;

