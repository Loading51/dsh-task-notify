param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadPath
)

$ErrorActionPreference = 'Stop'

# WinRT projection types (Windows 10 / 11).
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]

$payload = $null
try {
  if (Test-Path -LiteralPath $PayloadPath) {
    $payload = Get-Content -LiteralPath $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
  }
} finally {
  Remove-Item -LiteralPath $PayloadPath -Force -ErrorAction SilentlyContinue
}

if ($null -eq $payload) { exit 1 }

function Get-XmlText([string]$Value) {
  return $Value.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;')
}

$texts = @()
foreach ($line in @($payload.lines)) {
  if ($null -eq $line) { continue }
  $value = [string]$line
  if ($value.Trim() -eq '') { continue }
  $texts += '<text>' + (Get-XmlText $value) + '</text>'
}
if ($texts.Count -eq 0) { exit 0 }

$audio = if ($payload.silent) { '<audio silent="true" />' } else { '<audio src="ms-winsoundevent:Notification.Default" />' }
$xml = '<toast><visual><binding template="ToastGeneric">' + ($texts -join '') + '</binding></visual>' + $audio + '</toast>'

$document = New-Object Windows.Data.Xml.Dom.XmlDocument
$document.LoadXml($xml)

$toast = New-Object Windows.UI.Notifications.ToastNotification $document
if ($null -ne $payload.tag -and "$($payload.tag)" -ne '') { $toast.Tag = [string]$payload.tag }
if ($null -ne $payload.group -and "$($payload.group)" -ne '') { $toast.Group = [string]$payload.group }

$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier([string]$payload.appId)
$notifier.Show($toast)
exit 0
