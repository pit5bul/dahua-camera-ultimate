# Changelog

All notable changes to this project will be documented in this file.

## [1.2.1] - 2027-01-02

No changes to how the plugin works. If you're coming from 1.0.7 or earlier, see 1.2.0 below for what's new.

### 🔧 Changes

- Releases are now published to npm straight from GitHub Actions using trusted publishing, with signed provenance, instead of a stored npm token

## [1.2.0] - 2027-01-02

Includes everything from the GitHub releases 1.0.8 and 1.2, which were never published to npm. Thanks to @edrikk for these changes.

### ✨ New

- Snapshots are fetched straight from the camera instead of through FFmpeg, with FFmpeg as the fallback. Turn off with `videoConfig.nativeSnapshot`
- Optional minimum live view bitrate (`videoConfig.minBitrate`), not set by default
- Quality Profile is back in the settings form, defaulting to Balanced
- Declared Node 26 support

### 🔧 Changes

- Live audio is now offered to HomeKit as Opus, and `copyAudio` defaults to `false`. Configs that explicitly set `copyAudio` to `true` keep copying, which HomeKit can't play
- B-frames are off for VAAPI when no quality profile is set

### 🐛 Fixes

- Live view no longer freezes after a few minutes
- Live view over cellular works when audio is on
- RTCP now uses the ports advertised to HomeKit
- The event stream reconnects when the camera goes quiet, so motion events no longer stop until a restart
- After a rejected login, the event stream and snapshots wait 10 minutes before retrying, to avoid locking the camera account
- The event buffer no longer fills up with heartbeats
- FFmpeg path and debug options set in the settings form are now applied
- No more false "Snapshot timeout" warnings after successful snapshots

### 🔒 Security

- Camera credentials and SRTP keys are hidden in logged FFmpeg commands

## [1.0.3] - 2026-04-01

### 🔧 Fixes

- Restored unscoped package name `dahua-camera-ultimate`

## [1.0.2] - 2026-04-01

### 🔧 Fixes

- Fixed README links to point to scoped package name

## [1.0.2] - 2026-04-02

### 🔧 Changes

- Renamed package to `homebridge-dahua-camera-ultimate` for Homebridge UI discovery

## [1.0.1] - 2026-04-01

### 🔧 Fixes

- Minor internal fixes and improvements

## [1.0.2] - 2026-04-02

### 🔧 Changes

- Renamed package to `homebridge-dahua-camera-ultimate` for Homebridge UI discovery

## [1.0.1] - 2026-04-02

### 🔒 Security

- Upgraded dev dependencies to resolve security advisories

## [1.0.0] - 2026-03-25

### 🎉 Initial Release

First release of `dahua-camera-ultimate` — a direct Dahua IP camera plugin (not NVR-based).

**Key features:**
- Direct connection to individual Dahua IP cameras via CGI HTTP API
- Auto-detects camera model, serial number, and firmware on startup
- RTSP streaming (mainstream, substream, thirdstream)
- Instant JPEG snapshots via CGI snapshot API
- Real-time motion detection via event stream
- Hardware acceleration support (VAAPI, QuickSync, NVENC, AMF, VideoToolbox, V4L2)
- HomeKit Secure Video (HKSV) with prebuffering
- Resolution mode control (adaptive / force-max / force-custom)
- Homebridge Config UI X support
