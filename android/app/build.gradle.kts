// SPDX-License-Identifier: Apache-2.0
import groovy.json.JsonSlurper

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val repo: File = rootProject.file("..")
/** The Tauri app, which still ships. Its Kotlin files are used from there, unchanged. */
val tauriApp = File(repo, "src-tauri/gen/android/app")
val shellDist = File(repo, "web/shell/dist")

fun option(name: String): String? = providers.gradleProperty(name).orNull?.trim()?.takeIf { it.isNotEmpty() }

// -PworkfortReplaces=true builds with the shipping app's ID and takes over its data. Otherwise this
// app installs beside it.
val replaces = option("workfortReplaces") == "true"

// -PworkfortStore=play drops the permissions Google Play restricts, as WORKFORT_STORE does for the
// Tauri app. Unset builds the app people install themselves.
val store = option("workfortStore").orEmpty()
if (store !in listOf("", "play")) throw GradleException("workfortStore must be empty or play, not $store")

// -PworkfortAbis=arm64-v8a,armeabi-v7a
class Abi(val goArch: String, val clang: String)
val knownAbis = mapOf(
    "arm64-v8a" to Abi("arm64", "aarch64-linux-android"),
    "x86_64" to Abi("amd64", "x86_64-linux-android"),
    "armeabi-v7a" to Abi("arm", "armv7a-linux-androideabi"),
)
val abis = (option("workfortAbis") ?: "arm64-v8a,x86_64").split(",").map { it.trim() }
abis.forEach { if (it !in knownAbis) throw GradleException("workfortAbis: $it is not one of ${knownAbis.keys}") }

// As the Tauri CLI computes them.
val appVersion = option("workfortVersion") ?: (JsonSlurper().parse(File(repo, "src-tauri/tauri.conf.json")) as Map<*, *>)["version"] as? String ?: "0.0.1"
val appVersionCode = appVersion.substringBefore('-').split(".").map { it.toInt() }
    .let { (major, minor, patch) -> major * 1_000_000 + minor * 1_000 + patch }

// Release signing key, from the environment only. Without it a release APK is unsigned.
val releaseKeystore = providers.environmentVariable("WORKFORT_KEYSTORE").orNull?.takeIf { it.isNotBlank() }

android {
    compileSdk = 36
    ndkVersion = "27.0.12077973"
    // The package of the Kotlin code, and of the JNI names in Go. Not the app ID below.
    namespace = "com.workfort.app"
    defaultConfig {
        applicationId = if (replaces) "app.workfort.android" else "app.workfort.android.next"
        manifestPlaceholders["appLabel"] = if (replaces) "@string/app_name" else "WorkFort Preview"
        minSdk = 24
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersion
        ndk { abiFilters += abis }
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
    defaultConfig {
        // Which Firebase app the Google Play build belongs to. Not secret: every APK shows them.
        // Without all four the build works, but gets no push.
        for (name in listOf("AppId", "ApiKey", "ProjectId", "SenderId")) {
            val value = option("workfortFirebase$name").orEmpty()
            if (store == "play") {
                if (value.isEmpty()) logger.warn("workfortFirebase$name is not set: this build gets no push")
                if (!Regex("[A-Za-z0-9:._-]*").matches(value)) throw GradleException("workfortFirebase$name is malformed")
                buildConfigField("String", "FIREBASE_" + name.replace(Regex("(?<=[a-z])(?=[A-Z])"), "_").uppercase(), "\"$value\"")
            }
        }
    }
    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
    testOptions.unitTests.all {
        // One of the shared tests reads a file of its project by a relative path.
        it.workingDir = tauriApp
        it.systemProperty("workfort.android", projectDir.path)
        it.systemProperty("workfort.repo", repo.canonicalPath)
    }
}

// ---- What this app shares with the Tauri app ------------------------------------------------

/** Not used here: the activity and the downloads, which belong to Tauri and to Rust. */
val tauriOnly = listOf("MainActivity.kt", "generated/**", "MediaDownload*.kt", "Download*.kt")

val sharedKotlin = tasks.register<Sync>("copySharedKotlin") {
    from(File(tauriApp, "src/main/java")) { tauriOnly.forEach { exclude("**/$it") } }
    into(layout.buildDirectory.dir("shared/java"))
}
val sharedTests = tasks.register<Sync>("copySharedTests") {
    from(File(tauriApp, "src/test/java")) { exclude("**/Download*Test.kt") }
    into(layout.buildDirectory.dir("shared/testJava"))
}
val sharedResources = tasks.register<Sync>("copySharedResources") {
    from(File(tauriApp, "src/main/res")) {
        // This app has its own, narrower ones.
        exclude("layout/**", "xml/network_security_config.xml", "xml/file_paths.xml")
    }
    into(layout.buildDirectory.dir("shared/res"))
}

// The shell, which Go serves out of the APK, and the page of SudoApprovalActivity, which
// loads from the APK as well and never goes through Go.
val webFiles = tasks.register<Sync>("copyShell") {
    doFirst {
        if (!File(shellDist, "index.html").isFile) {
            throw GradleException("Build the shell first: mise run web:build")
        }
    }
    from(shellDist) { into("shell") }
    from(shellDist) {
        include("sudo-approval.html", "remoteEntry.js", "assets/**")
        into("sudo")
    }
    into(layout.buildDirectory.dir("shared/assets"))
}

// ---- The Go core ----------------------------------------------------------------------------

val goLibraries = abis.map { abi ->
    val target = knownAbis.getValue(abi)
    tasks.register<Exec>("buildGo_$abi") {
        description = "Builds the Go core for $abi"
        val module = File(repo, "go/scope")
        val out = layout.buildDirectory.file("go/$abi/libworkfort_lib.so")
        inputs.files(fileTree(module) { include("**/*.go", "**/*.c", "**/*.h", "go.mod", "go.sum") })
        outputs.file(out)
        workingDir = module
        environment(
            "CGO_ENABLED" to "1",
            "GOOS" to "android",
            "GOARCH" to target.goArch,
            "GOARM" to "7",
            "CC" to "${android.ndkDirectory}/toolchains/llvm/prebuilt/${ndkHost()}/bin/${target.clang}${android.defaultConfig.minSdk}-clang",
        )
        commandLine(
            "go", "build", "-trimpath", "-buildmode=c-shared", "-tags", "sqlite_omit_load_extension",
            // 16 KB pages: Google Play asks for them.
            "-ldflags", "-s -w -extldflags=-Wl,-z,max-page-size=16384,-soname,libworkfort_lib.so",
            "-o", out.get().asFile.path, "./cmd/scope-android",
        )
        // c-shared also writes a C header, which doesn't belong in the APK.
        doLast { File(out.get().asFile.parentFile, "libworkfort_lib.h").delete() }
    }
}

fun ndkHost(): String = if (System.getProperty("os.name").startsWith("Mac")) "darwin-x86_64" else "linux-x86_64"

// Firebase, and what uses it, is in builds for Google Play only. src/selfhosted has the same class
// without it.
if (store == "play") {
    for (type in listOf("debug", "release")) {
        android.sourceSets.getByName(type).manifest.srcFile("src/play/AndroidManifest.xml")
    }
    dependencies.add("implementation", "com.google.firebase:firebase-messaging:25.0.1")
}
android.sourceSets.getByName("main").java.srcDir(if (store == "play") "src/play/java" else "src/selfhosted/java")
android.sourceSets {
    getByName("main") {
        java.srcDir(layout.buildDirectory.dir("shared/java"))
        res.srcDir(layout.buildDirectory.dir("shared/res"))
        assets.srcDir(layout.buildDirectory.dir("shared/assets"))
        jniLibs.srcDir(layout.buildDirectory.dir("go"))
    }
    getByName("test") {
        java.srcDir(layout.buildDirectory.dir("shared/testJava"))
        resources.srcDir(File(tauriApp, "src/test/resources"))
    }
}
tasks.named("preBuild") { dependsOn(sharedKotlin, sharedTests, sharedResources) }
// Unit tests need neither the shell nor Go.
tasks.configureEach {
    val readsAssets = name.startsWith("merge") && name.endsWith("Assets") || name.contains("lint", ignoreCase = true)
    if (readsAssets) dependsOn(webFiles)
    if (name.startsWith("merge") && name.endsWith("JniLibFolders")) dependsOn(goLibraries)
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.json:json:20240303")
}
