-- CreateTable
CREATE TABLE `servers` (
    `id` VARCHAR(64) NOT NULL,
    `owner_id` VARCHAR(64) NOT NULL,
    `name` VARCHAR(255) NOT NULL,
    `host` VARCHAR(255) NOT NULL,
    `port` INTEGER NOT NULL DEFAULT 22,
    `ssh_user` VARCHAR(255) NOT NULL,
    `public_key` TEXT NOT NULL,
    `host_key` TEXT NULL,
    `host_key_confirmed_at` VARCHAR(40) NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,

    INDEX `servers_owner_created_idx`(`owner_id`, `created_at`),
    UNIQUE INDEX `servers_id_owner_key`(`id`, `owner_id`),
    UNIQUE INDEX `servers_owner_name_key`(`owner_id`, `name`),
    CONSTRAINT `servers_port_check` CHECK (`port` BETWEEN 1 AND 65535),
    CONSTRAINT `servers_host_key_confirmation_check` CHECK (`host_key` IS NOT NULL OR `host_key_confirmed_at` IS NULL),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `workspace_deployments` (
    `id` VARCHAR(64) NOT NULL,
    `owner_id` VARCHAR(64) NOT NULL,
    `workspace_id` VARCHAR(64) NOT NULL,
    `server_id` VARCHAR(64) NOT NULL,
    `app_name` VARCHAR(63) NOT NULL,
    `domain` VARCHAR(253) NOT NULL,
    `mode` ENUM('STATIC', 'SSR') NOT NULL,
    `acme_email` VARCHAR(254) NOT NULL,
    `version` INTEGER NOT NULL DEFAULT 1,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,

    UNIQUE INDEX `workspace_deployments_workspace_id_key`(`workspace_id`),
    INDEX `deploy_configs_server_owner_idx`(`server_id`, `owner_id`),
    INDEX `deploy_configs_owner_created_idx`(`owner_id`, `created_at`),
    UNIQUE INDEX `deploy_configs_id_owner_key`(`id`, `owner_id`),
    UNIQUE INDEX `deploy_configs_workspace_owner_key`(`workspace_id`, `owner_id`),
    UNIQUE INDEX `deploy_configs_server_app_key`(`server_id`, `app_name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deployment_jobs` (
    `id` VARCHAR(64) NOT NULL,
    `owner_id` VARCHAR(64) NOT NULL,
    `deployment_id` VARCHAR(64) NOT NULL,
    `server_id` VARCHAR(64) NOT NULL,
    `source_revision` VARCHAR(64) NULL,
    `app_name` VARCHAR(63) NOT NULL,
    `domain` VARCHAR(253) NOT NULL,
    `mode` ENUM('STATIC', 'SSR') NOT NULL,
    `acme_email` VARCHAR(254) NOT NULL,
    `status` VARCHAR(32) NOT NULL,
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `lease_fence` BIGINT NULL,
    `error_code` VARCHAR(64) NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,
    `started_at` VARCHAR(40) NULL,
    `finished_at` VARCHAR(40) NULL,

    INDEX `deploy_jobs_config_created_idx`(`deployment_id`, `owner_id`, `created_at`),
    INDEX `deploy_jobs_config_fence_idx`(`deployment_id`, `owner_id`, `lease_fence`),
    INDEX `deploy_jobs_owner_created_idx`(`owner_id`, `created_at`),
    INDEX `deploy_jobs_queue_idx`(`status`, `created_at`),
    INDEX `deploy_jobs_server_owner_idx`(`server_id`, `owner_id`),
    UNIQUE INDEX `deploy_jobs_id_owner_config_key`(`id`, `owner_id`, `deployment_id`),
    CONSTRAINT `deploy_jobs_attempt_check` CHECK (`attempt` >= 0),
    CONSTRAINT `deploy_jobs_fence_check` CHECK (`lease_fence` IS NULL OR `lease_fence` > 0),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deployment_leases` (
    `deployment_id` VARCHAR(64) NOT NULL,
    `owner_id` VARCHAR(64) NOT NULL,
    `holder_id` VARCHAR(128) NULL,
    `token_hash` VARCHAR(64) NULL,
    `fence` BIGINT NOT NULL DEFAULT 0,
    `expires_at` VARCHAR(40) NULL,
    `updated_at` VARCHAR(40) NOT NULL,

    INDEX `deploy_leases_expiry_idx`(`expires_at`),
    UNIQUE INDEX `deploy_leases_config_owner_key`(`deployment_id`, `owner_id`),
    CONSTRAINT `deploy_leases_state_check` CHECK (
        (`fence` >= 0 AND `holder_id` IS NULL AND `token_hash` IS NULL AND `expires_at` IS NULL)
        OR (`fence` > 0 AND `holder_id` IS NOT NULL AND `token_hash` IS NOT NULL AND `expires_at` IS NOT NULL)
    ),
    PRIMARY KEY (`deployment_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deployment_artifacts` (
    `id` VARCHAR(64) NOT NULL,
    `owner_id` VARCHAR(64) NOT NULL,
    `deployment_id` VARCHAR(64) NOT NULL,
    `job_id` VARCHAR(64) NOT NULL,
    `storage_key` VARCHAR(1024) NOT NULL,
    `sha256` VARCHAR(64) NOT NULL,
    `size_bytes` BIGINT NOT NULL,
    `created_at` VARCHAR(40) NOT NULL,

    INDEX `deploy_artifacts_job_owner_config_idx`(`job_id`, `owner_id`, `deployment_id`),
    INDEX `deploy_artifacts_owner_created_idx`(`owner_id`, `created_at`),
    CONSTRAINT `deploy_artifacts_size_check` CHECK (`size_bytes` >= 0),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `server_secrets` (
    `owner_id` VARCHAR(64) NOT NULL,
    `server_id` VARCHAR(64) NOT NULL,
    `purpose` VARCHAR(128) NOT NULL,
    `ciphertext` MEDIUMTEXT NOT NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,

    INDEX `server_secrets_owner_server_idx`(`owner_id`, `server_id`),
    PRIMARY KEY (`server_id`, `owner_id`, `purpose`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deployment_secrets` (
    `owner_id` VARCHAR(64) NOT NULL,
    `deployment_id` VARCHAR(64) NOT NULL,
    `purpose` VARCHAR(128) NOT NULL,
    `ciphertext` MEDIUMTEXT NOT NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `updated_at` VARCHAR(40) NOT NULL,

    INDEX `deploy_secrets_owner_config_idx`(`owner_id`, `deployment_id`),
    PRIMARY KEY (`deployment_id`, `owner_id`, `purpose`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `workspaces_id_owner_key` ON `workspaces`(`id`, `owner_id`);

-- AddForeignKey
ALTER TABLE `servers` ADD CONSTRAINT `servers_owner_id_fkey` FOREIGN KEY (`owner_id`) REFERENCES `auth_users`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `workspace_deployments` ADD CONSTRAINT `workspace_deployments_owner_id_fkey` FOREIGN KEY (`owner_id`) REFERENCES `auth_users`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `workspace_deployments` ADD CONSTRAINT `workspace_deployments_workspace_id_owner_id_fkey` FOREIGN KEY (`workspace_id`, `owner_id`) REFERENCES `workspaces`(`id`, `owner_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `workspace_deployments` ADD CONSTRAINT `workspace_deployments_server_id_owner_id_fkey` FOREIGN KEY (`server_id`, `owner_id`) REFERENCES `servers`(`id`, `owner_id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `deployment_jobs` ADD CONSTRAINT `deployment_jobs_deployment_id_owner_id_fkey` FOREIGN KEY (`deployment_id`, `owner_id`) REFERENCES `workspace_deployments`(`id`, `owner_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `deployment_jobs` ADD CONSTRAINT `deployment_jobs_server_id_owner_id_fkey` FOREIGN KEY (`server_id`, `owner_id`) REFERENCES `servers`(`id`, `owner_id`) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `deployment_leases` ADD CONSTRAINT `deployment_leases_deployment_id_owner_id_fkey` FOREIGN KEY (`deployment_id`, `owner_id`) REFERENCES `workspace_deployments`(`id`, `owner_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `deployment_artifacts` ADD CONSTRAINT `deployment_artifacts_job_id_owner_id_deployment_id_fkey` FOREIGN KEY (`job_id`, `owner_id`, `deployment_id`) REFERENCES `deployment_jobs`(`id`, `owner_id`, `deployment_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `server_secrets` ADD CONSTRAINT `server_secrets_server_id_owner_id_fkey` FOREIGN KEY (`server_id`, `owner_id`) REFERENCES `servers`(`id`, `owner_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `deployment_secrets` ADD CONSTRAINT `deployment_secrets_deployment_id_owner_id_fkey` FOREIGN KEY (`deployment_id`, `owner_id`) REFERENCES `workspace_deployments`(`id`, `owner_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

