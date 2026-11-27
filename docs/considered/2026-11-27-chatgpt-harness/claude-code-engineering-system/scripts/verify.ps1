# Conservative generic verifier. Supply actual local verification commands.
# Example:
# $env:VERIFY_COMMANDS = 'pnpm lint;pnpm typecheck;pnpm test'
# ./scripts/verify.ps1

$ErrorActionPreference = "Stop"
if (-not $env:VERIFY_COMMANDS) {
    Write-Error "No VERIFY_COMMANDS supplied. Inspect the repository and pass its real local verification commands."
    exit 2
}
$commands = $env:VERIFY_COMMANDS -split ";"
foreach ($command in $commands) {
    if ([string]::IsNullOrWhiteSpace($command)) { continue }
    Write-Host "`n>>> $command"
    & powershell -NoProfile -Command $command
    if ($LASTEXITCODE -ne 0) {
        throw "Verification command failed with exit code $LASTEXITCODE : $command"
    }
}
Write-Host "`nAll supplied verification commands completed successfully."
