import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("com.chaquo.python")
}

val repoRoot: File = rootProject.projectDir.parentFile

fun readProjectVersion(pyproject: File): String {
    if (!pyproject.isFile) return "1.6.0"
    val match = Regex("""(?m)^\s*version\s*=\s*"([^"]+)"\s*$""").find(pyproject.readText(Charsets.UTF_8))
    return match?.groupValues?.get(1)?.trim().orEmpty().ifEmpty { "1.6.0" }
}

fun computeVersionCode(versionName: String): Int {
    val parts = versionName.substringBefore("-").split(".").mapNotNull { it.toIntOrNull() }
    val major = parts.getOrElse(0) { 1 }
    val minor = parts.getOrElse(1) { 0 }
    val patch = parts.getOrElse(2) { 0 }
    return (major * 10000 + minor * 100 + patch).coerceAtLeast(1)
}

val appVersionName = readProjectVersion(File(repoRoot, "pyproject.toml"))
val versionCodeOverride = (findProperty("versionCode") as String?)?.trim()?.toIntOrNull()
val appVersionCode = (versionCodeOverride ?: computeVersionCode(appVersionName)).coerceAtLeast(1)
val releaseKeystorePath = System.getenv("CHAOXING_KEYSTORE_PATH")?.trim().orEmpty()
val releaseKeystorePassword = System.getenv("CHAOXING_KEYSTORE_PASSWORD")?.trim().orEmpty()
val releaseKeyAlias = System.getenv("CHAOXING_KEY_ALIAS")?.trim().orEmpty()
val releaseKeyPassword = System.getenv("CHAOXING_KEY_PASSWORD")?.trim().orEmpty()
val anyReleaseSigningEnv = listOf(
    releaseKeystorePath,
    releaseKeystorePassword,
    releaseKeyAlias,
    releaseKeyPassword,
).any { it.isNotEmpty() }
val hasReleaseSigning = releaseKeystorePath.isNotEmpty() &&
    File(releaseKeystorePath).isFile &&
    releaseKeystorePassword.isNotEmpty() &&
    releaseKeyAlias.isNotEmpty() &&
    releaseKeyPassword.isNotEmpty()
val allowUnsignedRelease = (findProperty("chaoxingAllowUnsignedRelease") as String?)
    ?.trim()
    ?.equals("true", ignoreCase = true) == true
val configuredAbis = (findProperty("chaoxingAbis") as String? ?: "arm64-v8a,armeabi-v7a")
    .split(",")
    .map { it.trim() }
    .filter { it.isNotEmpty() }

val generatedPythonDir = layout.buildDirectory.dir("generated/chaoxing_python")
val generatedWheelsDir = layout.buildDirectory.dir("generated/chaoxing_wheels")
val requirementsAndroidFile = File(repoRoot, "packaging/requirements-android.txt")
val webDistDir = File(repoRoot, "web/dist")
val isWindowsHost = System.getProperty("os.name").lowercase().contains("win")
val customBuildPython = (findProperty("chaoxingBuildPython") as String?)?.trim().orEmpty()
val hostPythonCmd: List<String> = when {
    customBuildPython.isNotEmpty() -> listOf(customBuildPython)
    isWindowsHost -> listOf("py", "-3.11")
    else -> listOf("python3")
}

// Chaquopy 17+ enforces --only-binary; pyaes 1.6.1 is pure Python but only ships an sdist on PyPI.
val preparePurePythonWheels = tasks.register<Exec>("preparePurePythonWheels") {
    group = "chaoxing"
    description = "Build pure-Python wheel(s) for sdist-only Android requirements (pyaes)."

    val outDir = generatedWheelsDir.get().asFile
    outputs.dir(outDir)
    inputs.property("pyaesSpec", "pyaes==1.6.1")

    doFirst {
        outDir.mkdirs()
    }
    commandLine(hostPythonCmd + listOf("-m", "pip", "wheel", "--no-deps", "--wheel-dir", outDir.absolutePath, "pyaes==1.6.1"))
}

val syncPythonSources = tasks.register<Sync>("syncPythonSources") {
    group = "chaoxing"
    description = "Sync root Python backend, resources, and web/dist into Chaquopy build directory without duplicating source in Git."

    doFirst {
        val indexHtml = File(webDistDir, "index.html")
        if (!indexHtml.isFile) {
            throw GradleException(
                "Missing web/dist/index.html at ${indexHtml.absolutePath}. Run `cd web && npm run build` first."
            )
        }
    }

    into(generatedPythonDir)

    from(repoRoot) {
        include("app.py")
    }
    from(File(repoRoot, "api")) {
        into("api")
        exclude("**/__pycache__/**", "**/*.pyc", "**/*.pyo")
    }
    from(File(repoRoot, "resource")) {
        into("resource")
        exclude("**/__pycache__/**", "**/*.pyc", "**/*.pyo")
    }
    from(webDistDir) {
        into("web/dist")
    }
}

android {
    namespace = "com.chaoxing.gui.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.chaoxing.gui.android"
        minSdk = 26
        // Target 33 (aligned with pace-forge) to avoid Android 15 6-hour dataSync FGS timeout on sideloaded APKs.
        @Suppress("ExpiredTargetSdkVersion")
        targetSdk = 33
        versionCode = appVersionCode
        versionName = appVersionName

        ndk {
            abiFilters += configuredAbis
        }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = File(releaseKeystorePath)
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources {
            excludes += setOf(
                "META-INF/LICENSE*",
                "META-INF/NOTICE*",
                "META-INF/AL2.0",
                "META-INF/LGPL2.1",
            )
        }
    }
}

chaquopy {
    defaultConfig {
        version = "3.11"

        if (customBuildPython.isNotEmpty()) {
            buildPython(customBuildPython)
        } else if (isWindowsHost) {
            buildPython("py", "-3.11")
        }

        pip {
            options("--find-links", generatedWheelsDir.get().asFile.absolutePath)
            install("-r", requirementsAndroidFile.absolutePath)
        }
    }

    sourceSets {
        getByName("main") {
            srcDir("src/main/python")
            srcDir(syncPythonSources.map { it.destinationDir })
        }
    }
}

val verifyReleaseSigning = tasks.register("verifyReleaseSigning") {
    group = "verification"
    description = "Ensure Release builds fail loudly when signing environment variables are missing or invalid."
    doLast {
        if (!hasReleaseSigning && !allowUnsignedRelease) {
            val reason = if (anyReleaseSigningEnv) {
                "Release signing environment variables are incomplete or keystore file does not exist at '$releaseKeystorePath'."
            } else {
                "Missing Release signing environment variables (CHAOXING_KEYSTORE_PATH, CHAOXING_KEYSTORE_PASSWORD, CHAOXING_KEY_ALIAS, CHAOXING_KEY_PASSWORD). Pass -PchaoxingAllowUnsignedRelease=true only for local R8 dry-run builds."
            }
            throw GradleException(reason)
        }
    }
}

tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("PythonSources")) {
        dependsOn(syncPythonSources)
    }
    if (name.startsWith("install") && name.endsWith("PythonRequirements")) {
        dependsOn(preparePurePythonWheels)
    }
    if (name == "assembleRelease" || name == "bundleRelease" || name == "packageRelease") {
        dependsOn(verifyReleaseSigning)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
