-- CreateTable
CREATE TABLE `agent_sessions` (
    `workspace_id` VARCHAR(64) NOT NULL,
    `session_id` VARCHAR(64) NOT NULL,
    `summary` VARCHAR(255) NOT NULL,
    `created_at` VARCHAR(40) NOT NULL,
    `last_active_at` VARCHAR(40) NOT NULL,

    INDEX `agent_sessions_workspace_idx`(`workspace_id`, `last_active_at`),
    PRIMARY KEY (`workspace_id`, `session_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
