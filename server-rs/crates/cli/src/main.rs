use std::{
    io::{self, Write},
    process::ExitCode,
};

use dsh_connect_cli::{
    EnvSnapshot, ParseFailure, error::ExitCode as CliExitCode, output, parse_args, run_with_io,
};

#[tokio::main]
async fn main() -> ExitCode {
    let env = EnvSnapshot::from_process();
    match parse_args(std::env::args_os()) {
        Ok(cli) => {
            let mut stdin = io::stdin().lock();
            let mut stdout = io::stdout().lock();
            let mut stderr = io::stderr().lock();
            let code = run_with_io(&cli, env, &mut stdin, &mut stdout, &mut stderr).await;
            ExitCode::from(code)
        }
        Err(ParseFailure::HelpOrVersion(text)) => {
            let mut stdout = io::stdout().lock();
            let _ = stdout.write_all(text.as_bytes());
            let _ = stdout.flush();
            ExitCode::from(CliExitCode::Success.code())
        }
        Err(ParseFailure::Usage { command, error }) => {
            let mut stderr = io::stderr().lock();
            let _ = output::write_failure(&mut stderr, &command, None, &error);
            ExitCode::from(error.exit_code().code())
        }
    }
}
