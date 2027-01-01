// SPDX-License-Identifier: Apache-2.0
plugins {
    id("com.android.application")
}

val repo: File = rootProject.file("..")
val shellDist = File(repo, "web/shell/dist")

fun option(name: String): String? = providers.gradleProperty(name).orNull?.trim()?.takeIf { it.isNotEmpty() }

// -PworkfortReplaces=true builds with the ID of the app on Google Play, as every release does.
// Otherwise this app installs beside it.
val replaces = option("workfortReplaces") == "true"

// -PworkfortStore=play drops the permissions Google Play restricts. Unset builds the app people install themselves.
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

// Releases have always had this version code, so an update has a higher one.
val appVersion = option("workfortVersion") ?: "0.1.0"
val appVersionCode = appVersion.substringBefore('-').split(".").map { it.toInt() }
    .let { (major, minor, patch) -> major * 1_000_000 + minor * 1_000 + patch }

// Release signing key, from the environment only. Without it a release APK is unsigned.
val releaseKeystore = providers.environmentVariable("WORKFORT_KEYSTORE").orNull?.takeIf { it.isNotBlank() }

android {
    compileSdk = 36
    ndkVersion = "30.0.16248370"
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
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
    }
    testOptions.unitTests.all {
        it.systemProperty("workfort.android", projectDir.path)
        it.systemProperty("workfort.repo", repo.canonicalPath)
    }
}

// ---- The shell ------------------------------------------------------------------------------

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
            "CC" to "${androidComponents.sdkComponents.ndkDirectory.get()}/toolchains/llvm/prebuilt/${ndkHost()}/bin/${target.clang}${android.defaultConfig.minSdk}-clang",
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

// Firebase and In-App Updates, and what uses them, are in builds for Google Play only. src/selfhosted
// has the same classes without them.
if (store == "play") {
    for (type in listOf("debug", "release")) {
        android.sourceSets.getByName(type).manifest.srcFile("src/play/AndroidManifest.xml")
    }
    dependencies.add("implementation", "com.google.firebase:firebase-messaging:26.0.3")
    dependencies.add("implementation", "com.google.android.play:app-update:2.1.0")
}
android.sourceSets.getByName("main").kotlin.directories += if (store == "play") "src/play/java" else "src/selfhosted/java"
android.sourceSets {
    getByName("main") {
        // The tasks that fill them: see dependsOn below.
        assets.directories += layout.buildDirectory.dir("shared/assets").get().asFile.path
        jniLibs.directories += layout.buildDirectory.dir("go").get().asFile.path
    }
}
// Unit tests need neither the shell nor Go.
tasks.configureEach {
    val readsAssets = name.startsWith("merge") && name.endsWith("Assets") || name.contains("lint", ignoreCase = true)
    if (readsAssets) dependsOn(webFiles)
    if (name.startsWith("merge") && name.endsWith("JniLibFolders")) dependsOn(goLibraries)
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.activity:activity-ktx:1.13.1")
    implementation("androidx.browser:browser:1.10.0")
    implementation("com.google.android.material:material:1.14.0")
    implementation("com.squareup.okhttp3:okhttp:5.4.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:5.4.0")
    testImplementation("org.json:json:20261213")
}
