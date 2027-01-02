# Private APK build environment; no app data or signing keys in this image.
FROM rust:1.101.0-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19

RUN apt-get update \
 && apt-get install -y --no-install-recommends openjdk-17-jdk-headless unzip python3 \
 && rm -rf /var/lib/apt/lists/*

ENV ANDROID_HOME=/opt/android-sdk
ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
ENV JAVA_TOOL_OPTIONS=-XX:ActiveProcessorCount=8
ENV NDK_HOME=/opt/android-sdk/ndk/30.0.16248370
ENV PATH=/opt/android-sdk/cmdline-tools/current/bin:/opt/android-sdk/platform-tools:$PATH
ENV CARGO_BUILD_JOBS=8

RUN curl --fail --location --retry 3 \
      https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip \
      --output /tmp/android-tools.zip \
 && printf '%s  %s\n' 4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583 /tmp/android-tools.zip > /tmp/android-tools.sha256 \
 && sha256sum --check /tmp/android-tools.sha256 \
 && mkdir -p /opt/android-sdk/cmdline-tools \
 && unzip -q /tmp/android-tools.zip -d /opt/android-sdk/cmdline-tools \
 && mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/current \
 && rm /tmp/android-tools.zip /tmp/android-tools.sha256

RUN python3 -c 'import subprocess; subprocess.run(["sdkmanager", "--licenses"], input="y\n" * 100, text=True, check=True); subprocess.run(["sdkmanager", "platform-tools", "platforms;android-37.0", "build-tools;37.0.0", "ndk;30.0.16248370"], input="y\n" * 100, text=True, check=True)'
RUN rustup target add aarch64-linux-android x86_64-linux-android
RUN curl --fail --location --retry 3 https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.xz -o /tmp/node.tar.xz \
 && echo '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae  /tmp/node.tar.xz' | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz --strip-components=1 -C /usr/local \
 && rm /tmp/node.tar.xz
RUN curl --fail --location --retry 3 https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip -o /tmp/bun.zip \
 && echo 'a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e  /tmp/bun.zip' | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp \
 && install /tmp/bun-linux-x64/bun /usr/local/bin/bun \
 && rm -r /tmp/bun.zip /tmp/bun-linux-x64
COPY tauri-cli/ /opt/tauri-cli/
RUN npm ci --ignore-scripts --prefix /opt/tauri-cli \
 && ln -s /opt/tauri-cli/node_modules/.bin/tauri /usr/local/bin/tauri
RUN useradd --create-home --uid 1000 builder

# Tauri's generated Android project currently compiles against API 36.
RUN sdkmanager "platforms;android-36" "build-tools;36.0.0"
RUN sdkmanager "build-tools;35.0.0"

# The launcher supplies the host UID and writable task-specific cache mounts.
USER builder
WORKDIR /src
CMD ["tauri", "--help"]
