set -eu
mkdir -p /tmp/ui/app
cd /tmp/ui
cp -r /src/gradle /src/gradlew /src/*.kts /src/gradle.properties .
cp -r /src/app/src /src/app/*.kts /src/app/*.pro app/
p=app/src/main/java/dev/remoteaudio/control
cp /tools/Preview.kt "$p/"
cp /tools/night_train.xml app/src/main/res/drawable/
sed -i '/requestNotificationPermissionIfNeeded()$/d; /handleWidgetIntent(intent, controller)/a\        controller.preview(intent.getStringExtra("screen") ?: "lyrics")' "$p/MainActivity.kt"
sed -i '/private val _ui =/a\    fun preview(screen: String) { _ui.value = dev.remoteaudio.control.previewState(screen); anchorPositionMs = 20000L }' "$p/data/ControlController.kt"
bash gradlew --no-daemon --max-workers=2 -PsideBySide=true :app:assembleDebug
cp app/build/outputs/apk/debug/app-debug.apk /out/ui-fixture.apk
