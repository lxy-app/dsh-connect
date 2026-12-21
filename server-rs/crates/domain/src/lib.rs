//! Pure domain model. Transport, database and async-runtime types do not belong here.

mod access;
mod error;
mod id;

pub use access::{Role, Scope};
pub use error::DomainError;
pub use id::{DeviceId, RequestId, UserId, WorkspaceId};
