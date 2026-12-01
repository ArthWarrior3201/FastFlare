// Standalone Gradle build of the Larkspur system apps, for fast iteration in
// Android Studio and for unit tests. The image itself builds these with the
// Android.bp files next to each module (platform-signed, privileged).
pluginManagement {
    repositories {
        google()
        // Google's mirror of Maven Central first; Central itself rate-limits busy networks.
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}
rootProject.name = "larkspur-apps"
include(":hwsec", ":setup", ":vault")
