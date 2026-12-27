plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

android {
    namespace = "dev.remoteaudio.control"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.remoteaudio.control"
        minSdk = 26
        targetSdk = 35
        manifestPlaceholders["appLabel"] = "@string/app_name"
        versionCode = 19
        versionName = "0.5.10"
    }

    signingConfigs {
        val storePath = providers.environmentVariable("AUDIO_SHARE_RELEASE_STORE_FILE").orNull
        val storePasswordValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_STORE_PASSWORD").orNull
        val keyAliasValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_KEY_ALIAS").orNull
        val keyPasswordValue = providers.environmentVariable("AUDIO_SHARE_RELEASE_KEY_PASSWORD").orNull
        if (storePath != null && storePasswordValue != null && keyAliasValue != null && keyPasswordValue != null) {
            create("release") {
                storeFile = file(storePath)
                storePassword = storePasswordValue
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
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

    kotlinOptions {
        jvmTarget = "17"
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
    val composeBom = platform("androidx.compose:compose-bom:2025.05.01")
    implementation(composeBom)

    implementation("androidx.core:core-ktx:1.15.0")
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

    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("io.coil-kt:coil-compose:2.7.0")
    // Local QR scanning for pairing. Camera frames stay on-device and nothing
    // is uploaded to an external service.
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    debugImplementation("androidx.compose.ui:ui-tooling")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
