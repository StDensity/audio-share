# Run from PowerShell with Linux Docker, /dev/kvm and Docker Desktop enabled.
# Only the disposable container gets adb commands. No phone or login required.
param(
    [switch]$SkipBuild,
    [string]$OutputDirectory = 'dist/ui',
    [switch]$ReducedMotion
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$out = Join-Path $root $OutputDirectory
New-Item -ItemType Directory -Force $out | Out-Null
$vm = 'audio-ui-' + [guid]::NewGuid().ToString('N')
function Invoke-UiDocker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker operation failed: $($args[0])" }
}
function Save-UiScreen([string]$name) {
    for ($i = 0; $i -lt 12; $i++) {
        $focus = Invoke-UiDocker exec $vm adb shell dumpsys window
        if ($focus -match 'mCurrentFocus.*dev.remoteaudio.control.preview/') { break }
        Start-Sleep -Seconds 2
    }
    if (!($focus -match 'mCurrentFocus.*dev.remoteaudio.control.preview/')) { throw "Preview not in foreground: $name" }
    Invoke-UiDocker exec $vm adb shell screencap -p /data/local/tmp/ui.png
    Invoke-UiDocker exec $vm adb pull /data/local/tmp/ui.png /tmp/ui.png
    Invoke-UiDocker cp "${vm}:/tmp/ui.png" "$out/$name.png"
    Invoke-UiDocker exec $vm adb shell rm -f /data/local/tmp/ui.png
}
if (!$SkipBuild) {
    Invoke-UiDocker run --rm -v "${root}/android:/src:ro" -v "${PSScriptRoot}:/tools:ro" -v "${out}:/out" -v ra-ui-test-gradle:/root/.gradle ghcr.io/cirruslabs/android-sdk:35 bash /tools/build.sh
}
$image = 'budtmo/docker-android@sha256:777bdf6b514d9fc143bc21d8c53f87de8418d93d8c89178c8d936460a43d636a'
Invoke-UiDocker run -d --name $vm --device=/dev/kvm --network none -e 'EMULATOR_DEVICE=Samsung Galaxy S10' -e 'EMULATOR_ADDITIONAL_ARGS=-no-window -no-audio -no-snapshot -gpu swiftshader_indirect' $image
try {
    $deadline = (Get-Date).AddMinutes(5)
    do {
        Start-Sleep -Seconds 3
        if ((Get-Date) -gt $deadline) { throw 'Android boot timed out' }
        $ready = docker exec $vm sh -c 'adb shell getprop sys.boot_completed 2>/dev/null || true'
    } until ($ready -match '^1')
    # Prevent launcher ANRs during density changes on cold emulator boots.
    Invoke-UiDocker exec $vm adb shell pm disable-user --user 0 com.google.android.apps.nexuslauncher
    Invoke-UiDocker exec $vm adb shell wm size 540x1170
    Invoke-UiDocker exec $vm adb shell wm density 210
    if ($ReducedMotion) {
        Invoke-UiDocker exec $vm adb shell settings put global animator_duration_scale 0
    }
    Invoke-UiDocker exec $vm adb shell input keyevent 82
    Invoke-UiDocker cp "$out/ui-fixture.apk" "${vm}:/tmp/test.apk"
    Invoke-UiDocker exec $vm adb install -g /tmp/test.apk
    foreach ($screen in 'lyrics','player','home','search','library','queue') {
        Invoke-UiDocker exec $vm adb shell am start -S -W -n dev.remoteaudio.control.preview/dev.remoteaudio.control.MainActivity --es screen $screen
        Start-Sleep -Seconds 3
        Save-UiScreen $screen
        if ($screen -eq 'lyrics') {
            Invoke-UiDocker exec $vm adb shell input swipe 280 834 280 401 570
            Start-Sleep -Seconds 2
            Save-UiScreen 'scroll'
            Invoke-UiDocker exec $vm adb shell input tap 267 1129
            Start-Sleep -Seconds 2
            Save-UiScreen 'follow'
        }
    }
} finally {
    Invoke-UiDocker rm -f $vm
}
