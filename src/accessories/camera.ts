import {
  API,
  HAP,
  Logger,
  PlatformAccessory,
  Service,
  AudioRecordingCodecType,
  AudioRecordingSamplerate,
} from 'homebridge';
import { DahuaCameraUltimatePlatformConfig, VideoConfig } from '../configTypes';
import { StreamingDelegate } from '../streaming/delegate';
import { RecordingDelegate } from '../streaming/recordingDelegate';
import { DEFAULT_CAMERA_CONFIG, DEFAULT_VIDEO_CONFIG } from '../settings';

export class CameraAccessory {
  private readonly hap: HAP;
  private readonly motionService?: Service;
  private readonly streamingDelegate: StreamingDelegate;
  private readonly recordingDelegate?: RecordingDelegate;
  private motionDetected = false;
  private motionTimeout?: NodeJS.Timeout;

  constructor(
    api: API,
    private readonly accessory: PlatformAccessory,
    private readonly config: DahuaCameraUltimatePlatformConfig,
    videoSource: string,
    stillSource: string,
    videoProcessor: string,
    private readonly log: Logger,
    fetchSnapshot?: () => Promise<Buffer>,
  ) {
    this.hap = api.hap;

    const videoConfig: VideoConfig & { source: string; stillImageSource: string } = {
      ...DEFAULT_VIDEO_CONFIG,
      ...config.videoConfig,
      source: videoSource,
      stillImageSource: stillSource,
    };

    const accessoryInfo = accessory.getService(this.hap.Service.AccessoryInformation);
    if (accessoryInfo) {
      accessoryInfo
        .setCharacteristic(this.hap.Characteristic.Manufacturer, config.manufacturer || DEFAULT_CAMERA_CONFIG.manufacturer)
        .setCharacteristic(this.hap.Characteristic.Model, config.model || DEFAULT_CAMERA_CONFIG.model)
        .setCharacteristic(this.hap.Characteristic.SerialNumber, config.serialNumber || `DAHUA-${config.host}`);
      if (config.firmwareRevision) {
        accessoryInfo.setCharacteristic(this.hap.Characteristic.FirmwareRevision, config.firmwareRevision);
      }
    }

    const cameraConfig = {
      name: config.name || config.host,
      manufacturer: config.manufacturer,
      model: config.model,
      serialNumber: config.serialNumber,
      firmwareRevision: config.firmwareRevision,
      motion: config.motion,
      motionTimeout: config.motionTimeout,
      videoConfig,
    };

    this.streamingDelegate = new StreamingDelegate(this.hap, cameraConfig as any, videoProcessor, log, fetchSnapshot);

    if (videoConfig.recording) {
      this.log.info(`[HKSV] Recording enabled for ${cameraConfig.name}`);
      this.recordingDelegate = new RecordingDelegate(log, cameraConfig.name, videoConfig, api, this.hap, videoProcessor);
    }

    const cameraControllerOptions = {
      cameraStreamCount: videoConfig.maxStreams || 2,
      delegate: this.streamingDelegate,
      streamingOptions: {
        supportedCryptoSuites: [this.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [1920, 1080, 30], [1280, 720, 30], [640, 480, 30], [640, 360, 30],
            [480, 360, 30], [480, 270, 30], [320, 240, 30], [320, 240, 15], [320, 180, 30],
          ] as [number, number, number][],
          codec: {
            profiles: [this.hap.H264Profile.BASELINE, this.hap.H264Profile.MAIN, this.hap.H264Profile.HIGH],
            levels: [this.hap.H264Level.LEVEL3_1, this.hap.H264Level.LEVEL3_2, this.hap.H264Level.LEVEL4_0],
          },
        },
        audio: videoConfig.audio ? {
          twoWayAudio: false,
          // Opus only: AAC-ELD needs libfdk_aac, which most distro FFmpeg builds lack. libopus is in the
          // bundled ffmpeg-for-homebridge and in distro builds.
          codecs: [
            { type: this.hap.AudioStreamingCodecType.OPUS, samplerate: this.hap.AudioStreamingSamplerate.KHZ_24 },
            { type: this.hap.AudioStreamingCodecType.OPUS, samplerate: this.hap.AudioStreamingSamplerate.KHZ_16 },
          ],
        } : undefined,
      },
      recording: !this.recordingDelegate ? undefined : {
        options: {
          prebufferLength: videoConfig.prebufferLength || 4000,
          overrideEventTriggerOptions: [this.hap.EventTriggerOption.MOTION, this.hap.EventTriggerOption.DOORBELL],
          mediaContainerConfiguration: [{ type: 0, fragmentLength: 4000 }],
          video: {
            type: this.hap.VideoCodecType.H264,
            parameters: {
              levels: [this.hap.H264Level.LEVEL3_1, this.hap.H264Level.LEVEL3_2, this.hap.H264Level.LEVEL4_0],
              profiles: [this.hap.H264Profile.BASELINE, this.hap.H264Profile.MAIN, this.hap.H264Profile.HIGH],
            },
            resolutions: [
              [320, 180, 30], [320, 240, 15], [320, 240, 30], [480, 270, 30], [480, 360, 30],
              [640, 360, 30], [640, 480, 30], [1280, 720, 30], [1280, 960, 30], [1920, 1080, 30],
            ] as [number, number, number][],
          },
          audio: {
            codecs: [{ type: AudioRecordingCodecType.AAC_LC, bitrateMode: 0, samplerate: [AudioRecordingSamplerate.KHZ_32], audioChannels: 1 }],
          },
        },
        delegate: this.recordingDelegate,
      },
    };

    const cameraController = new this.hap.CameraController(cameraControllerOptions);
    accessory.configureController(cameraController);

    if (config.motion !== false) {
      this.motionService = accessory.getService(this.hap.Service.MotionSensor) ||
        accessory.addService(this.hap.Service.MotionSensor, `${cameraConfig.name} Motion`);
      this.motionService.getCharacteristic(this.hap.Characteristic.MotionDetected).onGet(() => this.motionDetected);
    } else {
      const existing = accessory.getService(this.hap.Service.MotionSensor);
      if (existing) accessory.removeService(existing);
    }
  }

  triggerMotion(active: boolean): void {
    if (!this.motionService) return;
    if (this.motionTimeout) { clearTimeout(this.motionTimeout); this.motionTimeout = undefined; }
    if (active) {
      this.motionDetected = true;
      this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, true);
      const timeout = (this.config.motionTimeout ?? DEFAULT_CAMERA_CONFIG.motionTimeout) * 1000;
      if (timeout > 0) this.motionTimeout = setTimeout(() => this.triggerMotion(false), timeout);
    } else {
      this.motionDetected = false;
      this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);
    }
  }

  shutdown(): void {
    if (this.motionTimeout) clearTimeout(this.motionTimeout);
    this.streamingDelegate.stopAllStreams();
  }
}
