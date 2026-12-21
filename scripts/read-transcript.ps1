param([string]$Path, [int]$Tail = 30)
# Compact view of a Claude Code transcript: type, role, text / tool calls / results.
Get-Content $Path -Tail $Tail | ForEach-Object {
    try { $j = $_ | ConvertFrom-Json } catch { return }
    $parts = @()
    $content = $j.message.content
    if ($content -is [array]) {
        foreach ($b in $content) {
            switch ($b.type) {
                'text'        { $parts += $b.text }
                'thinking'    { $parts += '[thinking]' }
                'tool_use'    { $parts += "[tool_use $($b.name)] " + ($b.input | ConvertTo-Json -Compress -Depth 4) }
                'tool_result' { $parts += '[tool_result] ' + (($b.content | Out-String).Trim()) }
                default       { $parts += "[$($b.type)]" }
            }
        }
    } elseif ($content) { $parts += [string]$content }
    if ($j.content -and -not $j.message) { $parts += [string]$j.content }
    $line = "$($j.type) $($j.message.role): " + ($parts -join ' | ')
    $line = $line -replace '\s+', ' '
    if ($line.Length -gt 500) { $line = $line.Substring(0, 500) }
    if ($line.Trim() -ne "$($j.type) $($j.message.role):") { $line }
}
