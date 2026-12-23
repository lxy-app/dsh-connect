use std::{fmt, str::FromStr};

use crate::DomainError;

macro_rules! define_id {
    ($name:ident, $kind:literal) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, DomainError> {
                let value = value.into();
                if value.is_empty() || value.len() > 128 || value.contains(['\0', '\r', '\n']) {
                    return Err(DomainError::InvalidIdentifier($kind));
                }
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                self.as_str()
            }
        }

        impl FromStr for $name {
            type Err = DomainError;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                Self::new(value)
            }
        }

        impl TryFrom<String> for $name {
            type Error = DomainError;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::new(value)
            }
        }
    };
}

define_id!(UserId, "user");
define_id!(DeviceId, "device");
define_id!(RequestId, "request");
define_id!(WorkspaceId, "workspace");
define_id!(SessionId, "session");
define_id!(MobileDeviceId, "mobile device");

#[cfg(test)]
mod tests {
    use super::RequestId;

    #[test]
    fn identifiers_preserve_valid_values() {
        let id = RequestId::new("req_123").expect("valid request id");
        assert_eq!(id.as_str(), "req_123");
        assert_eq!(id.to_string(), "req_123");
    }

    #[test]
    fn identifiers_reject_empty_control_and_overlong_values() {
        for value in ["", "bad\0id", "bad\rid", "bad\nid", &"x".repeat(129)] {
            assert!(RequestId::new(value).is_err(), "accepted {value:?}");
        }
    }
}
