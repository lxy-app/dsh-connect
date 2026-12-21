use std::str::FromStr;

use crate::DomainError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    Owner,
    Admin,
    Member,
    Auditor,
}

impl Role {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::Member => "member",
            Self::Auditor => "auditor",
        }
    }
}

impl FromStr for Role {
    type Err = DomainError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "owner" => Ok(Self::Owner),
            "admin" => Ok(Self::Admin),
            "member" => Ok(Self::Member),
            "auditor" => Ok(Self::Auditor),
            _ => Err(DomainError::UnknownRole(value.to_owned())),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Scope {
    Read,
    Prompt,
    Cancel,
    Approve,
    Speech,
}

impl Scope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Prompt => "prompt",
            Self::Cancel => "cancel",
            Self::Approve => "approve",
            Self::Speech => "speech",
        }
    }
}

impl FromStr for Scope {
    type Err = DomainError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "read" => Ok(Self::Read),
            "prompt" => Ok(Self::Prompt),
            "cancel" => Ok(Self::Cancel),
            "approve" => Ok(Self::Approve),
            "speech" => Ok(Self::Speech),
            _ => Err(DomainError::UnknownScope(value.to_owned())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Role, Scope};

    #[test]
    fn scope_vocabulary_is_closed_and_lossless() {
        for value in ["read", "prompt", "cancel", "approve", "speech"] {
            let scope = value.parse::<Scope>().expect("known scope");
            assert_eq!(scope.as_str(), value);
        }
        assert!("shell".parse::<Scope>().is_err());
    }

    #[test]
    fn role_vocabulary_is_closed_and_lossless() {
        for value in ["owner", "admin", "member", "auditor"] {
            let role = value.parse::<Role>().expect("known role");
            assert_eq!(role.as_str(), value);
        }
        assert!("superuser".parse::<Role>().is_err());
    }
}
