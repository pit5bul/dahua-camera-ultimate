import { PlatformConfig } from 'homebridge';

export type StreamType = 'mainstream' | 'substream' | 'thirdstream';
export type EncoderType = 'software' | 'vaapi' | 'quicksync' | 'nvenc' | 'amf' | 'videotoolbox' | 'v4l2';
export type QualityProfile = '' | 'speed' | 'balanced' | 'quality';
export type ResolutionMode = 'adaptive' | 'force-max' | 'force-custom';
export type QualityPreset = '720p-standard' | '1080p-standard' | '1080p-hq';

/**
 * Platform configuration - one entry per physical camera
 */
export interface DahuaCameraUltimatePlatformConfig extends PlatformConfig {
  platform: 'Dahua_Camera_Ultimate';

  // Camera Connection (direct IP)
  host: string;
  port?: number;
  secure?: boolean;
  username: string;
  password: string;

  // Camera Identity
  name?: string;
  manufacturer?: string;
  model?: string;
  serialNumber?: string;
  firmwareRevision?: string;

  // Stream
  streamType?: StreamType;

  // Motion
  motion?: boolean;
  motionTimeout?: number;

  // Startup / Debug
  probeOnStartup?: boolean;
  probeTimeout?: number;
  debugMotion?: boolean;

  // FFmpeg
  videoProcessor?: string;

  // Video Config
  videoConfig?: VideoConfig;
}

export interface VideoConfig {
  // Quality preset (replaces separate maxWidth/maxHeight/maxBitrate)
  qualityPreset?: QualityPreset;
  maxWidth?: number;
  maxHeight?: number;
  maxBitrate?: number;
  minBitrate?: number;

  resolutionMode?: ResolutionMode;
  customWidth?: number;
  customHeight?: number;

  encoder?: EncoderType;
  qualityProfile?: QualityProfile;
  hwaccelDevice?: string;

  // Audio
  audio?: boolean;
  copyAudio?: boolean;  // true = -codec:a copy (HomeKit cannot play it), false = transcode to Opus

  // Flipping
  vflip?: boolean;
  hflip?: boolean;

  // HKSV
  recording?: boolean;
  prebuffer?: boolean;
  prebufferLength?: number;


  // Advanced / Debug
  // The settings form saves these three under videoConfig; older configs have them at the top level
  videoProcessor?: string;
  probeOnStartup?: boolean;
  debugMotion?: boolean;
  source?: string;
  stillImageSource?: string;
  nativeSnapshot?: boolean;
  maxStreams?: number;
  packetSize?: number;
  debug?: boolean;
}

export interface DetectedStreamInfo {
  videoCodec?: string;
  videoProfile?: string;
  width?: number;
  height?: number;
  fps?: number;
  videoBitrate?: number;
  audioCodec?: string;
  audioSampleRate?: number;
  audioChannels?: number;
  probedAt?: string;
}
