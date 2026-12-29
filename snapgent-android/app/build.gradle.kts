import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.snapgent.remote"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "dev.snapgent.remote"
        // Android 11+: AccessibilityService.takeScreenshot and ACTION_IME_ENTER.
        minSdk = 30
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.google.zxing:core:3.5.3")
    testImplementation("junit:junit:4.13.2")
    // Real org.json on the JVM test classpath; android.jar's copy is stubbed.
    testImplementation("org.json:json:20240303")
}

// Small heap: the unit tests only exercise crypto, and low-RAM machines fail to reserve the default.
tasks.withType<Test>().configureEach {
    maxHeapSize = "256m"
    jvmArgs("-XX:+UseSerialGC", "-Xss1m")
}
