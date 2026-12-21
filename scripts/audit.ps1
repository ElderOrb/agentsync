param(
    [string]$Relayd,
    [string]$Machine,
    [string]$Transport
)
"=== $env:COMPUTERNAME ==="
$dir = Join-Path $env:USERPROFILE '.claude\sessions'
$records = @()
foreach ($f in Get-ChildItem $dir -Filter *.json -ErrorAction SilentlyContinue) {
    try { $r = Get-Content $f.FullName -Raw | ConvertFrom-Json } catch { continue }
    $p = Get-Process -Id $r.pid -ErrorAction SilentlyContinue
    $records += [pscustomobject]@{ file = $f.Name; name = $r.name; pid = $r.pid; proc = $p.ProcessName; pipe = $r.messagingSocketPath }
}
"--- records: $($records.Count) ---"
$records | Format-Table name, pid, proc -AutoSize | Out-String -Width 200
"--- keeper-backed records (process = cmd) ---"
$records | Where-Object proc -eq 'cmd' | Format-Table name, pid, pipe -AutoSize | Out-String -Width 220
"--- records whose pid is dead ---"
$records | Where-Object { -not $_.proc } | Format-Table name, pid -AutoSize | Out-String -Width 200
"--- orphan keepers (ping process without a record) ---"
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -match 'ping -n 1000000' } | ForEach-Object {
    if (-not ($records | Where-Object pid -eq $_.ProcessId)) { "ORPHAN keeper pid $($_.ProcessId)" }
}
"--- relayd ---"
& node $Relayd status --machine $Machine | ConvertFrom-Json | Select-Object machine, mirrors, grants | Format-List | Out-String -Width 220
"--- presence files ---"
Get-ChildItem $Transport -Recurse -Filter *.json -ErrorAction SilentlyContinue | Where-Object FullName -match 'presence' | ForEach-Object { $_.FullName }
