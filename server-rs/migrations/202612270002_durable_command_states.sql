-- Sidecar state machine for durable command crash recovery.
-- Never alters idempotency_records or any Go/ent table; non-terminal states live
-- only here. Terminal command outcomes stay in idempotency_records and replay
-- from there (sidecar 'completed' and 'outcome_unknown' are both terminal).

CREATE TABLE IF NOT EXISTS durable_command_states (
    actor_user_id VARCHAR NOT NULL DEFAULT '',
    request_id VARCHAR NOT NULL,
    method VARCHAR NOT NULL,
    device_id VARCHAR NOT NULL,
    request_hash VARCHAR NOT NULL,
    wire_request_id VARCHAR NOT NULL,
    state VARCHAR NOT NULL,
    owner_instance_id VARCHAR NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT durable_command_states_pkey PRIMARY KEY (actor_user_id, request_id),
    CONSTRAINT durable_command_states_state_check
        CHECK (state IN ('started', 'submitted', 'completed', 'outcome_unknown'))
);

CREATE INDEX IF NOT EXISTS durable_command_states_state_idx
    ON durable_command_states (state);
