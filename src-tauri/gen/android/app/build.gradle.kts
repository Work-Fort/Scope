import com.android.build.gradle.tasks.PackageAndroidArtifact
import groovy.json.JsonSlurper
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// WORKFORT_VARIANT=<name> builds src-tauri/variants/<name>.json (also read by
// src-tauri/build.rs and web/shell/build-info.ts); see docs/android-tester-build.md.
val variantName = providers.environmentVariable("WORKFORT_VARIANT").orNull?.trim().orEmpty()
val appVariant: Map<*, *>? = variantName.takeIf { it.isNotEmpty() }?.let {
    JsonSlurper().parse(rootProject.file("../../variants/$it.json")) as Map<*, *>
}

// WORKFORT_STORE=play builds for Google Play: src/play/AndroidManifest.xml drops the
// permissions Play restricts. Unset builds the app people install themselves.
val store = providers.environmentVariable("WORKFORT_STORE").orNull?.trim().orEmpty()
if (store !in listOf("", "play")) throw GradleException("WORKFORT_STORE must be empty or play, not $store")

// Release signing key, from the environment only. Without it a release APK is unsigned.
val releaseKeystore = providers.environmentVariable("WORKFORT_KEYSTORE").orNull?.takeIf { it.isNotBlank() }

android {
    compileSdk = 36
    // The package of the Kotlin code, and of the JNI names in Rust. Not the app ID below.
    namespace = "com.workfort.app"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "app.workfort.android"
        (appVariant?.get("application_id_suffix") as String?)?.let { applicationIdSuffix = it }
        manifestPlaceholders["appLabel"] = appVariant?.get("app_name") ?: "@string/app_name"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        releaseKeystore?.let { path ->
            create("release") {
                fun secret(name: String) = providers.environmentVariable(name).orNull
                    ?: throw GradleException("$name is required with WORKFORT_KEYSTORE")
                storeFile = file(path)
                storePassword = secret("WORKFORT_KEYSTORE_PASSWORD")
                keyAlias = secret("WORKFORT_KEY_ALIAS")
                keyPassword = secret("WORKFORT_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
}

if (store == "play") {
    android.sourceSets.getByName("release").manifest.srcFile("src/play/AndroidManifest.xml")
}

// Play takes each versionCode once and only ever a higher one. The Tauri CLI writes it to
// tauri.properties; without that file the 1 above would end up in a bundle.
val versionCodeSet = tauriProperties.getProperty("tauri.android.versionCode") != null
tasks.withType<com.android.build.gradle.internal.tasks.FinalizeBundleTask>().configureEach {
    doFirst {
        if (!versionCodeSet) throw GradleException("No versionCode in tauri.properties: build bundles with mise run build:android-play")
    }
}

// The page of SudoApprovalActivity. It is loaded from the APK, not through Tauri, whose
// commands and pages it must stay apart from. The Tauri build has made web/shell/dist by now.
val sudoPage = tasks.register<Sync>("copySudoPage") {
    from(rootProject.file("../../../web/shell/dist")) {
        include("sudo-approval.html", "remoteEntry.js", "assets/**")
        into("sudo")
    }
    into(layout.buildDirectory.dir("sudoPage"))
}
android.sourceSets.getByName("main").assets.srcDir(layout.buildDirectory.dir("sudoPage"))
tasks.named("preBuild") { dependsOn(sudoPage) }

rust {
    rootDirRel = "../../../"
}

// Write every APK fresh. Updating an earlier one in place leaves the old space of a replaced
// library behind as padding, which doubled the APK in a reused workspace (#nexus#1136).
tasks.withType<PackageAndroidArtifact>().configureEach {
    // Needed with the delete: an incremental run would package only the changed files.
    outputs.upToDateWhen { false }
    doFirst {
        outputDirectory.get().asFile.listFiles { file -> file.extension == "apk" }?.forEach {
            if (!it.delete()) throw GradleException("Could not delete the earlier APK $it")
        }
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")