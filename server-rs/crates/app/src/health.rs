#[derive(Debug, Clone, Copy, Default)]
pub struct HealthService;

impl HealthService {
    pub const fn new() -> Self {
        Self
    }

    pub const fn check(self) -> HealthReport {
        HealthReport {
            status: HealthStatus::Up,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HealthReport {
    status: HealthStatus,
}

impl HealthReport {
    pub const fn status(self) -> HealthStatus {
        self.status
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthStatus {
    Up,
}

impl HealthStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Up => "ok",
        }
    }
}
