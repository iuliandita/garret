#!/usr/bin/env python3
"""Apply reproducible private-preview settings after Tauri Android generation."""
from pathlib import Path
import json
import shutil
import sys
import xml.etree.ElementTree as ET

source = Path(__file__).resolve().parent
repo = source.parent.parent
android = repo / "app/shell-tauri/src-tauri/gen/android"
main = android / "app/src/main"
if sys.argv[1:] == ["--canonicalize-config"]:
    # Tauri serializes desktop packaging HashMaps in a random order on Android.
    config = main / "assets/tauri.conf.json"
    config.write_text(json.dumps(json.loads(config.read_text()), sort_keys=True, separators=(",", ":")) + "\n")
    raise SystemExit(0)
if sys.argv[1:]:
    raise SystemExit("usage: prepare.py [--canonicalize-config]")
namespace = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", namespace)
manifest = main / "AndroidManifest.xml"
tree = ET.parse(manifest)
application = tree.getroot().find("application")
if application is None:
    raise SystemExit("generated Android manifest has no application")
# Transfers use the system document picker rather than a FileProvider.
for provider in application.findall("provider"):
    if provider.get(f"{{{namespace}}}name") == "androidx.core.content.FileProvider":
        application.remove(provider)
(main / "res/xml/file_paths.xml").unlink(missing_ok=True)
# The page is served from the APK, so the app asks for no network access.
for permission in tree.getroot().findall("uses-permission"):
    if permission.get(f"{{{namespace}}}name") == "android.permission.INTERNET":
        tree.getroot().remove(permission)
application.set(f"{{{namespace}}}allowBackup", "false")
application.set(f"{{{namespace}}}fullBackupContent", "false")
application.set(f"{{{namespace}}}dataExtractionRules", "@xml/data_extraction_rules")
activity = application.find("activity")
if activity is None or activity.get(f"{{{namespace}}}name") != ".MainActivity":
    raise SystemExit("generated Android main activity changed")
activity.set(f"{{{namespace}}}windowSoftInputMode", "adjustResize")
ET.indent(tree, space="    ")
tree.write(manifest, encoding="utf-8", xml_declaration=True)

rules = ET.Element("data-extraction-rules")
for kind in ("cloud-backup", "device-transfer"):
    section = ET.SubElement(rules, kind)
    for domain in ("root", "file", "database", "sharedpref", "external",
                   "device_root", "device_file", "device_database", "device_sharedpref"):
        ET.SubElement(section, "exclude", {"domain": domain, "path": "."})
ET.indent(rules, space="    ")
ET.ElementTree(rules).write(main / "res/xml/data_extraction_rules.xml", encoding="utf-8", xml_declaration=True)
for name in ("MainActivity.kt", "TransferPlugin.kt", "TransferLifecycle.kt"):
    shutil.copyfile(source / name, main / "java/com/usegarret/app" / name)
# Launcher icons come from scripts/render-icons, not the generator's defaults.
launchers = repo / "app/shell-tauri/src-tauri/icons/android"
for icon in sorted(launchers.glob("mipmap-*/*.png")):
    target = main / "res" / icon.parent.name / icon.name
    if not target.is_file():
        raise SystemExit(f"generated Android resources have no {icon.parent.name}/{icon.name}")
    shutil.copyfile(icon, target)

# The generated wrapper downloads Gradle without checking it.
wrapper = android / "gradle/wrapper/gradle-wrapper.properties"
wrapper_text = wrapper.read_text()
if "gradle-8.14.3-bin.zip" not in wrapper_text:
    raise SystemExit("generated Gradle version changed; update the pinned checksum")
if "distributionSha256Sum=" not in wrapper_text:
    wrapper.write_text(wrapper_text.rstrip("\n") + "\ndistributionSha256Sum="
                       "bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531\n")

# Gradle refuses any downloaded library or plugin whose checksum is not listed.
verification = source / "verification-metadata.xml"
if verification.is_file():
    shutil.copyfile(verification, android / "gradle/verification-metadata.xml")

properties = android / "gradle.properties"
lines = properties.read_text().splitlines()
settings = {"org.gradle.workers.max": "8", "org.gradle.parallel": "false", "org.gradle.daemon": "false"}
lines = [line for line in lines if line.partition("=")[0] not in settings]
properties.write_text("\n".join([*lines, *(f"{key}={value}" for key, value in settings.items())]) + "\n")
task = android / "buildSrc/src/main/java/com/usegarret/app/kotlin/BuildTask.kt"
task_source = task.read_text()
generated = 'listOf("tauri", "android", "android-studio-script")'
cli = shutil.which("tauri")
if cli is None:
    raise SystemExit("Tauri CLI is missing from PATH")
container_cli = f'listOf("{cli}", "android", "android-studio-script")'
if generated not in task_source and container_cli not in task_source:
    raise SystemExit("generated Tauri build command changed")
task.write_text(task_source.replace(generated, container_cli))
# Applies to Gradle ZIP/JAR tasks; AGP normalizes APK entry timestamps itself.
gradle = android / "build.gradle.kts"
archive_settings = '''
allprojects {
    tasks.withType<org.gradle.api.tasks.bundling.AbstractArchiveTask>().configureEach {
        isPreserveFileTimestamps = false
        isReproducibleFileOrder = true
    }
}
'''
if archive_settings not in gradle.read_text():
    with gradle.open("a") as output:
        output.write(archive_settings)
app_gradle = android / "app/build.gradle.kts"
canonicalize = '''
tasks.matching { it.name == "mergeUniversalReleaseAssets" }.configureEach {
    dependsOn("rustBuildUniversalRelease")
    doFirst {
        project.exec {
            commandLine("python3", "${rootDir}/../../../../../scripts/android/prepare.py", "--canonicalize-config")
        }
    }
}
'''
if canonicalize not in app_gradle.read_text():
    with app_gradle.open("a") as output:
        output.write(canonicalize)
print("Prepared Android preview: local data, bounded builds, lifecycle and keyboard handling")
