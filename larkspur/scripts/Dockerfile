# Reproducible build machine for Larkspur (Ubuntu 22.04, what AOSP 15 targets).
#   docker build -t larkspur-build -f scripts/Dockerfile .
#   docker run --rm -it -v $PWD:/larkspur -v /big/disk/aosp:/aosp -e AOSP_DIR=/aosp larkspur-build
#   (inside)  cd /larkspur && scripts/sync.sh && scripts/kernel.sh && scripts/build.sh
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      git git-lfs curl ca-certificates python3 python-is-python3 rsync zip unzip \
      build-essential bc bison flex libssl-dev libelf-dev libncurses-dev \
      openjdk-17-jdk-headless ccache file cpio lz4 \
      grub-pc-bin grub-efi-amd64-bin grub-common xorriso mtools \
      busybox-static util-linux fdisk dosfstools \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://storage.googleapis.com/git-repo-downloads/repo -o /usr/local/bin/repo \
 && chmod +x /usr/local/bin/repo \
 && git config --system user.name "Larkspur Builder" \
 && git config --system user.email "builder@localhost" \
 && git config --system color.ui false
ENV USE_CCACHE=1 CCACHE_DIR=/aosp/.ccache
WORKDIR /larkspur
