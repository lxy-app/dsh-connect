use clap::Parser;

/// AI and operator entry point for DSH Connect Server management.
///
/// Business commands are intentionally deferred until the versioned API client and
/// non-interactive output/error contracts are designed.
#[derive(Debug, Parser)]
#[command(
    name = "dsh-connect",
    version,
    about = "Manage DSH Connect through its versioned Server API",
    arg_required_else_help = true
)]
struct Cli;

fn main() {
    let _cli = Cli::parse();
}

#[cfg(test)]
mod tests {
    use clap::{CommandFactory, Parser, error::ErrorKind};

    use super::Cli;

    #[test]
    fn cli_definition_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn business_invocations_fail_closed_until_implemented() {
        let error = Cli::try_parse_from(["dsh-connect", "status"])
            .expect_err("an unimplemented operation must not succeed");
        assert_eq!(error.kind(), ErrorKind::UnknownArgument);
    }
}
