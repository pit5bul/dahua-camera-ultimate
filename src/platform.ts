import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
  Characteristic,
} from 'homebridge';
import { DahuaCameraUltimatePlatformConfig } from './configTypes';
import { PLATFORM_NAME, PLUGIN_NAME, DEFAULT_PLATFORM_CONFIG, DEFAULT_VIDEO_CONFIG, QUALITY_PRESETS, DEFAULT_QUALITY_PRESET } from './settings';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { DahuaCameraApi } from './dahua/api';
import { DahuaCameraEvents } from './dahua/events';
import { DahuaCameraStream } from './dahua/stream';
import { CameraAccessory } from './accessories/camera';
import { resolveFfmpegPath, checkFfmpegAvailable } from './ffmpeg/path';
import { probeStream } from './ffmpeg/probe';

/**
 * DahuaCameraUltimatePlatform
 *
 * Each instance represents a SINGLE physical Dahua IP camera connected directly by IP.
 * No NVR — no channel discovery — just connect and stream.
 */
export class DahuaCameraUltimatePlatform implements DynamicPlatformPlugin {
  public get Service(): typeof Service { return this.api.hap.Service; }
  public get Characteristic(): typeof Characteristic { return this.api.hap.Characteristic; }
  public readonly accessories: Map<string, PlatformAccessory> = new Map();

  private cameraAccessory?: CameraAccessory;
  private apiClient?: DahuaCameraApi;
  private events?: DahuaCameraEvents;
  private ffmpegPath = '';
  private ffprobePath = '';
  private readonly platformConfig: DahuaCameraUltimatePlatformConfig;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.platformConfig = { ...config } as DahuaCameraUltimatePlatformConfig;
    this.api.on('didFinishLaunching', () => this.initialize());
    this.api.on('shutdown', () => this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info(`Loading cached accessory: ${accessory.displayName}`);
    this.accessories.set(accessory.UUID, accessory);
  }

  private async initialize(): Promise<void> {
    if (!this.platformConfig.host || !this.platformConfig.username || !this.platformConfig.password) {
      this.log.error('Missing required config: host, username, and password are required');
      return;
    }

    // Resolve FFmpeg
    this.ffmpegPath = resolveFfmpegPath(this.platformConfig.videoProcessor || this.platformConfig.videoConfig?.videoProcessor);
    const ffmpegDir = dirname(this.ffmpegPath);
    const ffprobeCandidate = join(ffmpegDir, 'ffprobe');
    this.ffprobePath = existsSync(ffprobeCandidate) ? ffprobeCandidate : 'ffprobe';

    this.log.info(`Using FFmpeg: ${this.ffmpegPath}`);
    const ffmpegCheck = await checkFfmpegAvailable(this.ffmpegPath);
    if (!ffmpegCheck.available) {
      this.log.error(`FFmpeg not available: ${ffmpegCheck.error}`);
      return;
    }
    this.log.info(`FFmpeg version: ${ffmpegCheck.version}`);

    // Connect to camera
    const port = this.platformConfig.port || DEFAULT_PLATFORM_CONFIG.port;
    const secure = this.platformConfig.port === 443 || (this.platformConfig.secure ?? DEFAULT_PLATFORM_CONFIG.secure);
    this.log.info(`Connecting to camera at ${secure ? 'https' : 'http'}://${this.platformConfig.host}:${port}`);

    this.apiClient = new DahuaCameraApi(
      this.platformConfig.host,
      port,
      secure,
      this.platformConfig.username,
      this.platformConfig.password,
      this.log,
    );

    // Fetch camera info
    try {
      const info = await this.apiClient.getDeviceInfo();
      if (info.model && !this.platformConfig.model) this.platformConfig.model = info.model;
      if (info.serialNumber && !this.platformConfig.serialNumber) this.platformConfig.serialNumber = info.serialNumber;
      if (info.firmwareVersion && !this.platformConfig.firmwareRevision) this.platformConfig.firmwareRevision = info.firmwareVersion;
      const displayName = this.platformConfig.name || info.name || this.platformConfig.host;
      this.log.info(`📷 Camera: ${displayName} | Model: ${info.model || 'Unknown'} | S/N: ${info.serialNumber || 'Unknown'}`);
    } catch (err) {
      this.log.warn(`Could not fetch camera info: ${err}`);
    }

    // Resolve quality preset into maxWidth/maxHeight/maxBitrate
    const vc = this.platformConfig.videoConfig || {};
    if (vc.qualityPreset && !vc.maxWidth) {
      const preset = QUALITY_PRESETS[vc.qualityPreset] || QUALITY_PRESETS[DEFAULT_QUALITY_PRESET];
      vc.maxWidth = preset.maxWidth;
      vc.maxHeight = preset.maxHeight;
      vc.maxBitrate = preset.maxBitrate;
    }

    // Build stream URLs — always channel 1 for direct cameras
    const streamType = this.platformConfig.streamType || 'mainstream';
    const streamBuilder = new DahuaCameraStream(
      this.platformConfig.host, port, secure,
      this.platformConfig.username, this.platformConfig.password,
    );

    const videoSource = streamBuilder.buildFfmpegSource(streamType);
    const stillSource = streamBuilder.buildFfmpegStillSource();

    this.log.info(`RTSP source: ${videoSource.replace(/:[^:@]+@/, ':***@')}`);

    // Optional probe
    if (this.platformConfig.probeOnStartup ?? vc.probeOnStartup) {
      const urlMatch = videoSource.match(/(rtsp:\/\/[^\s]+)/);
      if (urlMatch) {
        this.log.info('Probing camera stream...');
        try {
          const detected = await probeStream(
            this.ffprobePath, urlMatch[1],
            this.platformConfig.probeTimeout || DEFAULT_PLATFORM_CONFIG.probeTimeout,
            this.log,
          );
          if (detected) {
            this.log.info(`Stream: ${detected.videoCodec} ${detected.width}x${detected.height} @ ${detected.fps}fps` +
              (detected.audioCodec ? ` + ${detected.audioCodec}` : ''));
          }
        } catch (err) {
          this.log.warn(`Probe failed: ${err}`);
        }
      }
    }

    await this.createAccessory(videoSource, stillSource);
    this.startMotionListener();
  }

  private async createAccessory(videoSource: string, stillSource: string): Promise<void> {
    const cameraName = this.platformConfig.name || this.platformConfig.host;
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}-${this.platformConfig.host}`);

    let accessory = this.accessories.get(uuid);
    const isNew = !accessory;

    if (isNew) {
      this.log.info(`Adding new camera: ${cameraName}`);
      accessory = new this.api.platformAccessory(cameraName, uuid);
    } else {
      this.log.info(`Restoring cached camera: ${cameraName}`);
    }

    accessory!.context.cameraConfig = this.platformConfig;

    this.platformConfig.videoConfig = {
      ...DEFAULT_VIDEO_CONFIG,
      ...(this.platformConfig.videoConfig || {}),
    };

    this.cameraAccessory = new CameraAccessory(
      this.api,
      accessory!,
      this.platformConfig,
      videoSource,
      stillSource,
      this.ffmpegPath,
      this.log,
      this.apiClient ? () => this.apiClient!.getSnapshot() : undefined,
    );

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory!]);
      this.accessories.set(uuid, accessory!);
    }
  }

  private startMotionListener(): void {
    if (!this.apiClient || !this.cameraAccessory) return;

    this.events = new DahuaCameraEvents(
      this.apiClient,
      this.log,
      this.platformConfig.debugMotion ?? this.platformConfig.videoConfig?.debugMotion ?? false,
    );

    this.events.onMotion((_eventType, active) => {
      this.cameraAccessory?.triggerMotion(active);
    });

    this.events.start();
  }

  private shutdown(): void {
    this.log.info('Shutting down Dahua Camera Ultimate...');
    if (this.events) this.events.stop();
    if (this.cameraAccessory) this.cameraAccessory.shutdown();
  }
}
