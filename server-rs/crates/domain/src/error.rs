use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("invalid {0} identifier")]
    InvalidIdentifier(&'static str),
    #[error("unknown role: {0}")]
    UnknownRole(String),
    #[error("unknown durable method: {0}")]
    UnknownDurableMethod(String),
    #[error("unknown scope: {0}")]
    UnknownScope(String),
}
