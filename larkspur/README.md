# Larkspur

An Android build (16, on Google's official base) that asks one question at first boot: do you want it **Minimal** or **Maximal**? It keeps your keys in the phone's security chip and stays smooth on phones with 2 GB of RAM.

![Setup screens, Minimal and Maximal](docs/screens.jpg)
![Maximal in dark mode, the owner check after a factory reset, and the Vault](docs/screens-dark.jpg)

*These are the real setup screens, rendered from the Compose code by the screenshot tests.*

## What's in it

| Part | What it does | Where |
|---|---|---|
| **Setup** | First-boot wizard: language, Minimal/Maximal (live preview, dark switch), Wi-Fi, screen lock, Vault, recovery code. Replaces AOSP's blank stub setup. | `vendor/larkspur/packages/setup` |
| **Style** | The same picker in the app drawer, for switching looks after setup. | same app |
| **Vault** | Theft protection backed by the security chip (details below). | `vendor/larkspur/packages/vault` |
| **hwsec** | Finds the security chip by actually making keys in it, and reads the chip-signed attestation (bootloader locked? boot verified?). | `vendor/larkspur/packages/hwsec` |
| **larkspur-tune** | Sizes the system to the hardware at every boot: heaps, low-memory killer, zram, multi-gen LRU, blur. | `vendor/larkspur/prebuilt` |
| **Targets** | `gsi_arm64`: one `system.img` for any Project Treble phone. `pc_x86_64`: a bootable `.iso` for VMs, PCs and x86 tablets. | `vendor/larkspur/products`, `device/larkspur` |

### Minimal vs Maximal

Choosing a style changes the whole system, not just setup:

- **Colours:** Material You seeded with the style's accent. Minimal uses the *neutral* palette, Maximal uses *vibrant*.
- **Corners:** an overlay sets the system-wide corner radii (tight for Minimal, big and soft for Maximal).
- **Icons and grid:** rounded-rect icons with a 4×4 grid, or squircle icons with a 5×5 grid.
- **Wallpaper:** drawn on the device in your accent colour at the screen's own resolution, so it adds nothing to the image.
- **Animation speed:** crisp 0.8× for Minimal, full 1.0× for Maximal, shortened further on weak phones.

On a weak phone Maximal keeps the bold look but drops the costly effects: no moving backgrounds, no blur, and a plain cross-fade between pages. That is how it stays smooth.

### Security: the Vault

The Vault uses the best security hardware it can find:

1. a **StrongBox** secure element (Titan M, Samsung eSE and others),
2. a **TPM 2.0** (PCs and VMs),
3. the **TEE** (TrustZone).

It checks each one by generating a real key and asking Android's KeyInfo where the key actually lives. A feature flag is never trusted on its own. **If there is no usable chip, the Vault is simply not set up.** It never pretends that software keys are a chip.

When the Vault is on:

- **SIM pulled → phone locks down.** Fingerprint and face stop working until the PIN is entered (the same "Lockdown" as the power menu).
- **Too many wrong PINs → lockdown.** The limit is set by `LOCKDOWN_AFTER_FAILED_UNLOCKS`.
- **Turning protections off needs the chip.** It takes a cipher operation with an owner key that lives inside the chip and only works right after a strong biometric or the PIN. Software on the phone cannot fake this.
- **Factory reset doesn't help a thief.** The Vault owns the reset-protection partition, which a reset does not erase. A reset phone asks for its old screen lock or the owner's **recovery code**: 120 random bits, shown once in setup, stored only as a PBKDF2 hash. On Android 15 the code also releases the system's own reset-protection secret.
- **Banking:** apps that use Android's hardware key store get keys in the chip. The Vault also warns you if the chip reports an unlocked bootloader.

> **Honest limits.** Many banking apps use Google Play Integrity. That check only passes on Google-certified builds, and no custom ROM is certified, so some banking apps will refuse to run on Larkspur however secure the device is. Also, phones don't have TPMs; StrongBox is the phone equivalent. On PCs, AOSP has no TPM-backed key store yet. Larkspur detects the TPM but keeps the Vault off until a TPM KeyMint backend reports itself with `ro.larkspur.tpm.keystore=1` (see Roadmap).

### Speed on old hardware

`larkspur-tune` runs before anything else at boot. It rounds the visible RAM up to the size the phone was sold with and picks a class:

| Class | When | What changes |
|---|---|---|
| `go` | 2 GB or less | Android Go-style `low_ram` mode, 96/192 MB app heaps, aggressive memory reclaim (PSI-based), bigger zram, no blur, shorter animations |
| `lite` | 3 GB or less, or 4 CPU cores or fewer | 192/384 MB heaps, tuned low-memory killer, no blur |
| `standard` | anything bigger | full effects |

On every device:

- zram with lz4 is set up if the vendor didn't set up swap. Swap reads one page at a time (`page-cluster=0`), which suits zram.
- Multi-gen LRU (MGLRU) is turned on, with a working-set guard so the phone doesn't thrash.
- Storage read-ahead is set to suit flash.
- Apps are compiled with profile-guided compilation. SystemUI, the launcher and Settings are compiled fully ahead of time, and so is Setup, so first boot is smooth too.

## Get it

**Phones:** download `larkspur-<version>-gsi-arm64.zip` from this repo's [Releases](../../releases). Unzip it and follow `FLASHING.txt`. It works on Project Treble phones with an unlockable bootloader (most phones from 2019 on). Unlocking the bootloader erases the phone, and so does flashing.

## Make your own

### Quick build: no compiling, any computer (or none)

Larkspur can be added to **Google's official prebuilt Android image** (the AOSP Generic System Image) instead of compiling Android from source. Everything is checked along the way:

- the download, against Google's published SHA-256;
- the SELinux rules, compiled against the image's own policy with every safety check on;
- the permission allowlist, generated from the image's own framework;
- every file written into the image: size, owner, mode and SELinux label.

The build takes about 2 minutes, around 10 GB of disk, and any amount of RAM:

```sh
scripts/repack-gsi.sh        # -> out/release/larkspur-1.0-gsi-arm64.zip
```

**With no computer at all:** edit `larkspur.conf` on GitHub. Then open **Actions → Larkspur image → Run workflow**, and download the result about 10 minutes later. To publish a release instead, push a tag such as `larkspur-v1.1`.

Your apps are signed with **your own key**, created in `out/keys/` on the first build; back it up. On GitHub, store it as the secrets `LARKSPUR_KEYSTORE_B64` and `LARKSPUR_KEYSTORE_PASS` so every build uses the same key.

**What the quick build gives up**, compared with a full source build:

- **The base image is Google's.** You get Google's security patch level, and new patches arrive when Google publishes a new image (update `GSI_URL`/`GSI_SHA256`).
- **Lockdown is weaker.** The apps aren't signed with the platform key, so a pulled SIM *locks the screen*, but fingerprint and face aren't switched off until the PIN is entered.
- **Setup asks once for device admin.** The Vault can't switch itself on as a device admin, so setup asks you to tap **Allow** once.
- **No icon shapes.** Google's image has no icon-shape overlays, so Minimal and Maximal differ by colour, corners, grid, wallpaper and motion, not icon shape.
- **Verified boot stays off.** The image is flashed with verified boot disabled, as with every custom system image.

### Full build from source

Everything you would want to change is in **one file**, [`larkspur.conf`](larkspur.conf):

- the OS name and version,
- the default style (or always ask),
- both accent colours,
- which security chip to use, including `SECURE_CHIP="custom"` with your own chip's KeyMint instance,
- the SIM-removal lock,
- the lockdown threshold,
- the RAM limit for the lite profile,
- the zram size.

Edit it, rebuild, and the image follows it.

```sh
git clone https://github.com/ArthWarrior3201/FastFlare && cd FastFlare/larkspur
$EDITOR larkspur.conf            # rename it, recolour it, pick the chip
scripts/sync.sh                  # download Android 15 (AOSP), ~150 GB
scripts/kernel.sh                # only for the PC/VM .iso
scripts/build.sh                 # -> out/release/*.img and *.iso + SHA256SUMS
```

**What you need:** Linux x86_64 (or WSL2 on Windows), about 350 GB of free disk, and **16 GB of RAM plus 32 GB of swap** at minimum. With 64 GB of RAM a build takes 2–3 hours; on 16 GB it takes roughly 6–10 hours, and the scripts lower the number of parallel jobs to match. `scripts/Dockerfile` gives you a matching build environment. Set `AOSP_DIR=/big/disk/aosp` to keep the source on another drive.

#### Building on Windows (WSL2) with 16 GB

1. WSL only gets half your RAM by default. In Windows, create `%UserProfile%\.wslconfig`:
   ```ini
   [wsl2]
   memory=14GB
   swap=32GB
   ```
   Then run `wsl --shutdown` in PowerShell and reopen Ubuntu.
2. Keep everything **inside Linux** (`~/FastFlare`, `AOSP_DIR=~/aosp`), never under `/mnt/c`. The Windows drive is about 10× slower and breaks Android's case-sensitive file names. The scripts refuse to build there.
3. WSL's disk grows on its own, but the drive it lives on (usually C:) needs about 350 GB free.
4. Build only the phone image the first time: `scripts/build.sh gsi_arm64`. It skips the kernel build and the PC parts.
5. Don't use Windows for anything heavy while it builds. If it runs out of memory, rerun the same command; the build resumes where it stopped. You can also force fewer jobs with `JOBS=4 scripts/build.sh gsi_arm64`.

### Put it on a phone (any Project Treble phone, Android 9 or newer)

Unlock the bootloader, which **erases the phone**. Then:

```sh
fastboot reboot fastboot
fastboot flash system out/release/larkspur-1.0-gsi-arm64.img
fastboot -w            # wipe data
fastboot reboot
```

The phone keeps its own vendor drivers, including its StrongBox/TEE key store and its reset-protection partition. That is why the Vault works on real phones.

### Run it in a VM or on a PC

Write the `.iso` to a USB stick (`dd`, Rufus or Etcher), or attach it to a VM. The boot menu offers **Live** (nothing is saved), **Installed**, **Install to this computer** (UEFI; it erases the chosen disk) and a troubleshooting shell.

```sh
qemu-system-x86_64 -enable-kvm -m 4G -smp 4 -cdrom out/release/larkspur-1.0-x86_64.iso \
  -device virtio-vga-gl -display gtk,gl=on -device virtio-tablet-pci -device virtio-keyboard-pci \
  -nic user,model=virtio-net-pci -chardev socket,id=tpm,path=/tmp/swtpm.sock \
  -tpmdev emulator,id=tpm0,chardev=tpm -device tpm-crb,tpmdev=tpm0
```

In a VM, the mouse acts as a finger: taps and swipes, no cursor, exactly like a phone. Real touchscreens (USB or I²C HID multitouch, Goodix, Silead) are built into the kernel. The `swtpm` lines are optional and give the VM a TPM.

## Status

The apps, the boot tuner and the build tooling are tested; the full OS image has not been built yet. Here is what has actually been checked:

| Piece | State |
|---|---|
| Setup, Style, Vault, hwsec apps | Compile (release APKs, R8), **25 unit tests** + **11 screenshot tests** pass |
| `larkspur-tune`, config validation, low-memory build checks, `.iso` packaging | **62 shell tests** pass. `mkiso.sh` builds a real hybrid BIOS+UEFI ISO with the initrd and installer |
| Quick-build phone image (`repack-gsi.sh`) | **Built.** Android 16 (Dec 2025 patch) + Larkspur, all checks above pass. **Not yet booted on a phone**: please report what happens |
| Source-build GSI product (`gsi_arm64`) | Written against AOSP 15 conventions; **not yet built** (needs the 350 GB machine above). Expect a few build fixes on the first run, mostly SELinux policy and property names |
| PC/VM product (`pc_x86_64`) | **Experimental.** The initrd → Android hand-off and the mesa/drm_hwcomposer/minigbm vendor stack need bring-up on real hardware; QEMU with virtio is the reference |

## Roadmap

- **TPM-backed KeyMint** for PCs. Seal the KeyMint root key to the TPM, so keys are bound to the machine. The Vault already detects the TPM and turns on as soon as this backend sets `ro.larkspur.tpm.keystore=1`.
- **Over-the-air updates** (A/B for the GSI, image swap for the PC).
- **Signed release builds:** your own platform, verity and release keys (`make dist` + `sign_target_files_apks`).
- **CI:** build the GSI on a large self-hosted runner and publish `.img`/`.iso` releases.

## Tests

```sh
tests/run.sh                                        # build scripts, tuner, ISO packaging
cd vendor/larkspur/packages
gradle testDebugUnitTest                            # unit tests (all three modules)
gradle :setup:recordRoborazziDebug                  # re-render the screenshots
```

## Layout

```
larkspur.conf                    the one file you edit
scripts/                         sync, build, kernel, mkiso, configure, Dockerfile
vendor/larkspur/
  config/                        product config: common, performance, security
  products/                      lunch targets (larkspur_gsi_arm64, larkspur_pc_x86_64)
  prebuilt/                      larkspur-tune + larkspur.rc (boot-time sizing, kernel hardening)
  overlay/                       framework / settings defaults, Minimal & Maximal overlays
  sepolicy/                      SELinux policy for the tuner and properties
  permissions/                   privileged-permission allowlist
  packages/                      Setup, Vault, hwsec (Gradle for Android Studio + Android.bp for AOSP)
device/larkspur/pc_x86_64/       PC/VM board: initrd, installer, kernel config, fstab, touch configs
tests/                           shell test suite
```

Larkspur is built on the Android Open Source Project. Android is a trademark of Google LLC; this project is not affiliated with or endorsed by Google.
