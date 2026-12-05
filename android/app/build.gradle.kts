import java.io.FileInputStream
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Версия Android-клиента (F03/F10): CI передаёт -PversionCode/-PversionName из
// тега android-vX.Y.Z. Локально без -P значения берутся из android/version.properties,
// чтобы каждая сборка имела осмысленный versionCode (а не вечный 1).
val versionProps = Properties().apply {
    val file = rootProject.file("version.properties")
    if (file.exists()) FileInputStream(file).use { load(it) }
}
val appVersionCode = (providers.gradleProperty("versionCode").orNull
    ?: versionProps.getProperty("versionCode")
    ?: "1").toInt()
val appVersionName = providers.gradleProperty("versionName").orNull
    ?: versionProps.getProperty("versionName")
    ?: "0.1.0"

// Подпись release-сборки (F03): keystore и пароли приходят из переменных окружения
// (CI, secrets) или из gradle properties (локальная машина разработчика).
// Без секретов assembleRelease падает с понятным сообщением, а debug-сборка
// остаётся доступной для разработки.
val releaseKeystore = providers.environmentVariable("UNDERTOW_KEYSTORE").orNull
    ?: providers.gradleProperty("undertowKeystore").orNull
val releaseKeystorePassword = providers.environmentVariable("UNDERTOW_KEYSTORE_PASSWORD").orNull
    ?: providers.gradleProperty("undertowKeystorePassword").orNull
val releaseKeyAlias = providers.environmentVariable("UNDERTOW_KEY_ALIAS").orNull
    ?: providers.gradleProperty("undertowKeyAlias").orNull
val releaseKeyPassword = providers.environmentVariable("UNDERTOW_KEY_PASSWORD").orNull
    ?: providers.gradleProperty("undertowKeyPassword").orNull
val hasReleaseSigning = !releaseKeystore.isNullOrBlank() &&
    !releaseKeystorePassword.isNullOrBlank() &&
    !releaseKeyAlias.isNullOrBlank() &&
    !releaseKeyPassword.isNullOrBlank()

android {
    namespace = "co.undertow.mobile"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "co.undertow.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        isCoreLibraryDesugaringEnabled = true
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true }
    configurations.configureEach {
        exclude(group = "com.squareup.okhttp3", module = "okhttp-android")
        resolutionStrategy.force("com.squareup.okhttp3:okhttp:4.12.0")
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseKeystore!!)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                // v1 нужен старым устройствам и некоторым прошивкам; v2 — базовый
                // для Android 7+. Оба включаем, чтобы APK ставился на minSdk 26.
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    buildTypes {
        getByName("release") {
            // minify выключен намеренно: включение R8 — отдельная задача, сейчас
            // важно не сломать сборку (F03). APK не debuggable по умолчанию.
            isMinifyEnabled = false
            isShrinkResources = false
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
        }
    }

    packaging {
        resources.excludes += setOf(
            "META-INF/DEPENDENCIES",
            "META-INF/INDEX.LIST"
        )
        // META-INF/LICENSE*/NOTICE* больше НЕ вырезаем (F12): в APK обязаны
        // попадать лицензии NewPipeExtractor (GPLv3), OkHttp, Media3 и др.
        // Но в разных jar лежат файлы с одинаковым путём, и AGP падает на
        // дубликатах — схлопываем их в одну копию на файл, а не выбрасываем.
        resources.pickFirsts += setOf(
            "META-INF/LICENSE",
            "META-INF/LICENSE.txt",
            "META-INF/LICENSE.md",
            "META-INF/NOTICE",
            "META-INF/NOTICE.txt",
            "META-INF/NOTICE.md",
            "META-INF/DEPENDENCIES.txt"
        )
    }
}

// Fail-closed: без keystore release-сборка падает с понятным сообщением, а не
// выпускает неподписанный или debug-подписанный APK (F03).
val checkReleaseSigning = tasks.register("checkReleaseSigning") {
    doLast {
        if (!hasReleaseSigning) {
            throw GradleException(
                "Release-сборка Android без подписи запрещена. Задай UNDERTOW_KEYSTORE, " +
                    "UNDERTOW_KEYSTORE_PASSWORD, UNDERTOW_KEY_ALIAS, UNDERTOW_KEY_PASSWORD " +
                    "(переменные окружения или -P... в ~/.gradle/gradle.properties). " +
                    "Для локальной разработки используй assembleDebug."
            )
        }
    }
}
tasks.configureEach {
    if (name == "assembleRelease" || name == "bundleRelease" ||
        name == "packageRelease" || name == "installRelease"
    ) {
        dependsOn(checkReleaseSigning)
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.media3:media3-exoplayer:1.5.1")
    implementation("androidx.media3:media3-common:1.5.1")
    implementation("androidx.media3:media3-session:1.5.1")
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.github.teamnewpipe:NewPipeExtractor:v0.27.1")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs_nio:2.1.4")
}
