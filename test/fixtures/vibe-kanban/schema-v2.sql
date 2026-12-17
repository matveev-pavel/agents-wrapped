CREATE TABLE tasks (
    id          BLOB PRIMARY KEY,
    project_id  BLOB NOT NULL,
    title       TEXT NOT NULL,
    description TEXT,
    status      TEXT NOT NULL DEFAULT 'todo'
                   CHECK (status IN ('todo','inprogress','done','cancelled','inreview')),
    created_at  TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'subsec')), parent_workspace_id BLOB REFERENCES "workspaces"(id),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);
CREATE TABLE "attachments" (
    id                    BLOB PRIMARY KEY,
    file_path             TEXT NOT NULL,  -- relative path within cache/images/
    original_name         TEXT NOT NULL,
    mime_type             TEXT,
    size_bytes            INTEGER,
    hash                  TEXT NOT NULL UNIQUE,  -- SHA256 for deduplication
    created_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec'))
);
CREATE TABLE "task_attachments" (
    id                    BLOB PRIMARY KEY,
    task_id               BLOB NOT NULL,
    attachment_id              BLOB NOT NULL,
    created_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (attachment_id) REFERENCES images(id) ON DELETE CASCADE,
    UNIQUE(task_id, attachment_id)  -- Prevent duplicate associations
);
CREATE TABLE merges (
    id              BLOB PRIMARY KEY,
    workspace_id BLOB NOT NULL,
    merge_type      TEXT NOT NULL CHECK (merge_type IN ('direct', 'pr')),
    
    -- Direct merge fields (NULL for PR merges)
    merge_commit    TEXT,
    
    -- PR merge fields (NULL for direct merges)
    pr_number       INTEGER,
    pr_url          TEXT,
    pr_status       TEXT CHECK (pr_status IN ('open', 'merged', 'closed')),
    pr_merged_at    TEXT,
    pr_merge_commit_sha TEXT,
    
    created_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    target_branch_name TEXT NOT NULL, repo_id BLOB NOT NULL DEFAULT X'00',

    -- Data integrity constraints
    CHECK (
        (merge_type = 'direct' AND merge_commit IS NOT NULL 
         AND pr_number IS NULL AND pr_url IS NULL) 
        OR 
        (merge_type = 'pr' AND pr_number IS NOT NULL AND pr_url IS NOT NULL 
         AND pr_status IS NOT NULL AND merge_commit IS NULL)
    ),
    
    FOREIGN KEY (workspace_id) REFERENCES "workspaces"(id) ON DELETE CASCADE
);
CREATE TABLE tags (
    id            BLOB PRIMARY KEY,
    tag_name      TEXT NOT NULL CHECK(INSTR(tag_name, ' ') = 0),
    content       TEXT NOT NULL CHECK(content != ''),
    created_at    TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'subsec'))
);
CREATE TABLE "execution_process_logs" (
    execution_id      BLOB NOT NULL,
    logs              TEXT NOT NULL,      -- JSONL format (one LogMsg per line)
    byte_size         INTEGER NOT NULL,
    inserted_at       TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    FOREIGN KEY (execution_id) REFERENCES execution_processes(id) ON DELETE CASCADE
);
CREATE TABLE scratch (
    id           BLOB NOT NULL,
    scratch_type TEXT NOT NULL,
    payload      TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    PRIMARY KEY (id, scratch_type)
);
CREATE TABLE repos (
    id           BLOB PRIMARY KEY,
    path         TEXT NOT NULL UNIQUE,
    name         TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now', 'subsec'))
, setup_script TEXT, cleanup_script TEXT, copy_files TEXT, parallel_setup_script INTEGER NOT NULL DEFAULT 0, dev_server_script TEXT, default_target_branch TEXT, default_working_dir TEXT, archive_script TEXT);
CREATE TABLE project_repos (
    id                      BLOB PRIMARY KEY,
    project_id              BLOB NOT NULL,
    repo_id                 BLOB NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE,
    UNIQUE (project_id, repo_id)
);
CREATE TABLE "workspace_repos" (
    id            BLOB PRIMARY KEY,
    workspace_id    BLOB NOT NULL,
    repo_id       BLOB NOT NULL,
    target_branch TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    FOREIGN KEY (workspace_id) REFERENCES "workspaces"(id) ON DELETE CASCADE,
    FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE,
    UNIQUE (workspace_id, repo_id)
);
CREATE TABLE execution_process_repo_states (
    id                   BLOB PRIMARY KEY,
    execution_process_id BLOB NOT NULL,
    repo_id              BLOB NOT NULL,
    before_head_commit   TEXT,
    after_head_commit    TEXT,
    merge_commit         TEXT,
    created_at           TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at           TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    FOREIGN KEY (execution_process_id) REFERENCES execution_processes(id) ON DELETE CASCADE,
    FOREIGN KEY (repo_id) REFERENCES repos(id) ON DELETE CASCADE,
    UNIQUE (execution_process_id, repo_id)
);
CREATE TABLE "projects" (
    id                BLOB PRIMARY KEY,
    name              TEXT NOT NULL,
    remote_project_id BLOB,
    created_at        TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now', 'subsec'))
, default_agent_working_dir TEXT DEFAULT '');
CREATE TABLE sessions (
    id              BLOB PRIMARY KEY,
    workspace_id    BLOB NOT NULL,
    executor        TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')), agent_working_dir TEXT, name TEXT,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);
CREATE TABLE "execution_processes" (
    id              BLOB PRIMARY KEY,
    session_id      BLOB NOT NULL,
    executor_action TEXT NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'running'
                       CHECK (status IN ('running','completed','failed','killed')),
    exit_code       INTEGER,
    dropped         INTEGER NOT NULL DEFAULT 0,
    started_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    completed_at    TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now', 'subsec')), run_reason TEXT NOT NULL DEFAULT 'setupscript'
    CHECK (run_reason IN ('setupscript',
                               'cleanupscript',
                               'archivescript',
                               'codingagent',
                               'devserver')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE TABLE coding_agent_turns (
    id                    BLOB PRIMARY KEY,
    execution_process_id  BLOB NOT NULL,
    agent_session_id      TEXT,
    prompt                TEXT,
    summary               TEXT,
    created_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec')), seen INTEGER NOT NULL DEFAULT 0, agent_message_id TEXT,
    FOREIGN KEY (execution_process_id) REFERENCES execution_processes(id) ON DELETE CASCADE
);
CREATE TABLE migration_state (
    id TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,  -- 'project', 'task', 'pr_merge'
    local_id TEXT NOT NULL,
    remote_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',  -- 'pending', 'migrated', 'failed', 'skipped'
    error_message TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    UNIQUE(entity_type, local_id)
);
CREATE TABLE "workspaces" (
    id                 BLOB PRIMARY KEY,
    task_id            BLOB,
    container_ref      TEXT,
    branch             TEXT NOT NULL,
    setup_completed_at TEXT,
    created_at         TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    archived           INTEGER NOT NULL DEFAULT 0,
    pinned             INTEGER NOT NULL DEFAULT 0,
    name               TEXT
, worktree_deleted BOOLEAN NOT NULL DEFAULT FALSE);
CREATE TABLE "workspace_attachments" (
    id                    BLOB PRIMARY KEY,
    workspace_id          BLOB NOT NULL,
    attachment_id              BLOB NOT NULL,
    created_at            TEXT NOT NULL DEFAULT (datetime('now', 'subsec')),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    FOREIGN KEY (attachment_id) REFERENCES images(id) ON DELETE CASCADE,
    UNIQUE(workspace_id, attachment_id)
);
CREATE TABLE pull_requests (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id BLOB,
    repo_id BLOB,
    pr_url TEXT NOT NULL UNIQUE,
    pr_number INTEGER NOT NULL,
    pr_status TEXT NOT NULL DEFAULT 'open',
    target_branch_name TEXT NOT NULL,
    merged_at TEXT,
    merge_commit_sha TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    synced_at DATETIME
);
CREATE INDEX idx_tasks_project_created_at
ON tasks (project_id, created_at DESC);
CREATE INDEX idx_execution_process_logs_execution_id_inserted_at
    ON execution_process_logs (execution_id, inserted_at);
CREATE INDEX idx_scratch_created_at ON scratch(created_at);
CREATE INDEX idx_project_repos_project_id ON project_repos(project_id);
CREATE INDEX idx_project_repos_repo_id ON project_repos(repo_id);
CREATE INDEX idx_eprs_process_id ON execution_process_repo_states(execution_process_id);
CREATE INDEX idx_eprs_repo_id ON execution_process_repo_states(repo_id);
CREATE INDEX idx_merges_repo_id ON merges(repo_id);
CREATE UNIQUE INDEX idx_projects_remote_project_id
    ON projects(remote_project_id)
    WHERE remote_project_id IS NOT NULL;
CREATE INDEX idx_sessions_workspace_id ON sessions(workspace_id);
CREATE INDEX idx_merges_workspace_id ON merges(workspace_id);
CREATE INDEX idx_merges_open_pr ON merges(workspace_id, pr_status)
WHERE merge_type = 'pr' AND pr_status = 'open';
CREATE INDEX idx_tasks_parent_workspace_id ON tasks(parent_workspace_id);
CREATE INDEX idx_execution_processes_session_id ON execution_processes(session_id);
CREATE INDEX idx_execution_processes_status ON execution_processes(status);
CREATE INDEX idx_coding_agent_turns_execution_process_id ON coding_agent_turns(execution_process_id);
CREATE INDEX idx_coding_agent_turns_agent_session_id ON coding_agent_turns(agent_session_id);
CREATE INDEX idx_workspace_repos_workspace_id ON workspace_repos(workspace_id);
CREATE INDEX idx_workspace_repos_repo_id ON workspace_repos(repo_id);
CREATE INDEX idx_sessions_workspace_id_created_at
ON sessions (workspace_id, created_at DESC);
CREATE INDEX idx_projects_created_at
ON projects (created_at DESC);
CREATE INDEX idx_eprs_process_repo
ON execution_process_repo_states (execution_process_id, repo_id);
CREATE INDEX idx_workspace_repos_lookup 
ON workspace_repos (workspace_id, repo_id);
CREATE INDEX idx_merges_type_status 
ON merges (merge_type, pr_status);
CREATE INDEX idx_migration_state_status ON migration_state(status);
CREATE INDEX idx_migration_state_entity_type ON migration_state(entity_type);
CREATE INDEX idx_migration_state_entity_lookup ON migration_state(entity_type, local_id);
CREATE INDEX idx_execution_processes_run_reason
        ON execution_processes(run_reason);
CREATE INDEX idx_execution_processes_session_status_run_reason
        ON execution_processes (session_id, status, run_reason);
CREATE INDEX idx_execution_processes_session_run_reason_created
        ON execution_processes (session_id, run_reason, created_at DESC);
CREATE INDEX idx_workspaces_task_id_created_at
    ON workspaces (task_id, created_at DESC);
CREATE INDEX idx_workspaces_created_at
    ON workspaces (created_at DESC);
CREATE INDEX idx_workspaces_container_ref
    ON workspaces (container_ref) WHERE container_ref IS NOT NULL;
CREATE INDEX idx_pull_requests_status ON pull_requests(pr_status);
CREATE INDEX idx_pull_requests_workspace_id ON pull_requests(workspace_id);
CREATE INDEX idx_attachments_hash ON attachments(hash);
CREATE INDEX idx_task_attachments_task_id ON task_attachments(task_id);
CREATE INDEX idx_task_attachments_attachment_id ON task_attachments(attachment_id);
CREATE INDEX idx_workspace_attachments_workspace_id
    ON workspace_attachments(workspace_id);
CREATE INDEX idx_workspace_attachments_attachment_id
    ON workspace_attachments(attachment_id);
