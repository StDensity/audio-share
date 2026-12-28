plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// Release version derivation. Local debug builds keep the legacy defaults;
// release builds may set AUDIO_SHARE_VERSION=vX.Y.Z (or X.Y.Z), optionally
// overridden by AUDIO_SHARE_VERSION_NAME / AUDIO_SHARE_VERSION_CODE.
val legacyVersionCode = 19
val legacyVersionName = "0.5.10"

fun parseReleaseVersion(raw: String): Triple<Int, Int, Int>? {
    val match = Regex("""^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""")
        .matchEntire(raw.trim()) ?: return null
    return Triple(match.groupValues[1].toInt(), match.groupValues[2].toInt(), match.groupValues[3].toInt())
}

fun versionCodeFromReleaseVersion(raw: String, parts: Triple<Int, Int, Int>): Int {
    val (major, minor, patch) = parts
    if (minor > 999 || patch > 999) {
        throw GradleException("Version $raw must have minor and patch <= 999 for the Android versionCode scheme")
    }
    val code = major * 1_000_000 + minor * 1_000 + patch
    if (code <= legacyVersionCode) {
        throw GradleException(
            "Version $raw maps to Android versionCode $code, which must be greater than existing versionCode $legacyVersionCode",
        )
    }
    if (code > 2_100_000_000) {
        throw GradleException("Version $raw maps to Android versionCode $code above the Android maximum 2100000000")
    }
    return code
}

val configuredVersion = providers.environmentVariable("AUDIO_SHARE_VERSION").orNull?.trim().orEmpty()
val parsedVersion = if (configuredVersion.isEmpty()) {
    null
} else {
    parseReleaseVersion(configuredVersion)
        ?: throw GradleException("AUDIO_SHARE_VERSION must be vX.Y.Z or X.Y.Z, got: $configuredVersion")
}
val resolvedVersionName = providers.environmentVariable("AUDIO_SHARE_VERSION_NAME").orNull
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?: parsedVersion?.let { "${it.first}.${it.second}.${it.third}" }
    ?: legacyVersionName
val resolvedVersionCode = providers.environmentVariable("AUDIO_SHARE_VERSION_CODE").orNull
    ?.trim()
    ?.takeIf { it.isNotEmpty() }
    ?.let { raw ->
        raw.toIntOrNull()?.takeIf { it > 0 }
            ?: throw GradleException("AUDIO_SHARE_VERSION_CODE must be a positive integer")
    }
    ?: parsedVersion?.let { versionCodeFromReleaseVersion(configuredVersion, it) }
    ?: legacyVersionCode

val releaseStoreFileValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_STORE_FILE").orNull
    ?.trim()?.takeIf { it.isNotEmpty() }
val releaseStorePasswordValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_STORE_PASSWORD").orNull
    ?.takeIf { it.isNotEmpty() }
val releaseKeyAliasValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_KEY_ALIAS").orNull
    ?.trim()?.takeIf { it.isNotEmpty() }
val releaseKeyPasswordValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_KEY_PASSWORD").orNull
    ?.takeIf { it.isNotEmpty() }
val releaseSigningValues = mapOf(
    "AUDIO_SHARE_RELEASE_STORE_FILE" to releaseStoreFileValue,
    "AUDIO_SHARE_RELEASE_STORE_PASSWORD" to releaseStorePasswordValue,
    "AUDIO_SHARE_RELEASE_KEY_ALIAS" to releaseKeyAliasValue,
    "AUDIO_SHARE_RELEASE_KEY_PASSWORD" to releaseKeyPasswordValue,
)
val missingReleaseSigning = releaseSigningValues.filterValues { it == null }.keys.sorted()
val releaseTaskRequested = gradle.startParameter.taskNames.any { taskName ->
    val simple = taskName.substringAfterLast(':')
    simple.contains("Release", ignoreCase = true) ||
        simple == "build" ||
        simple == "assemble" ||
        simple == "bundle"
}
if (releaseTaskRequested && missingReleaseSigning.isNotEmpty()) {
    throw GradleException(
        "Release signing credentials are required for release builds; missing: ${missingReleaseSigning.joinToString(", ")}",
    )
}

android {
    namespace = "dev.remoteaudio.control"
    compileSdk {
        version = release(37) {
            minorApiLevel = 2
        }
    }

    defaultConfig {
        applicationId = "dev.remoteaudio.control"
        minSdk = 26
        targetSdk = 35
        manifestPlaceholders["appLabel"] = "@string/app_name"
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
    }

    signingConfigs {
        if (missingReleaseSigning.isEmpty()) {
            val storeFileValue = file(releaseStoreFileValue!!)
            if (!storeFileValue.isFile) {
                throw GradleException("AUDIO_SHARE_RELEASE_STORE_FILE does not point to a readable keystore file")
            }
            create("release") {
                storeFile = storeFileValue
                storePassword = releaseStorePasswordValue
                keyAlias = releaseKeyAliasValue
                keyPassword = releaseKeyPasswordValue
            }
        }
    }

    buildTypes {
        debug {
            if (providers.gradleProperty("sideBySide").orNull == "true") {
                applicationIdSuffix = ".preview"
                versionNameSuffix = "-preview"
                manifestPlaceholders["appLabel"] = "Audio Share Preview"
            }
            isMinifyEnabled = false
            // Uses the SDK's debug signing key; no private key is stored in this repository.
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.12.00")
    implementation(composeBom)

    implementation("androidx.core:core-ktx:1.20.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("androidx.media3:media3-exoplayer:1.7.1")
    implementation("androidx.media3:media3-session:1.7.1")
    implementation("androidx.media3:media3-datasource-okhttp:1.7.1")

    // Receive-only WebRTC for Auto and WebRTC modes. Same org.webrtc API from
    // upstream WebRTC; review the pinned Android WebRTC dependency before use.
    implementation("io.github.webrtc-sdk:android:150.7871.10")

    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    // Local QR scanning for pairing. Camera frames stay on-device and nothing
    // is uploaded to an external service.
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    debugImplementation("androidx.compose.ui:ui-tooling")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:5.5.1")
}
