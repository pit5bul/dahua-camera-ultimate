import {
  AudioStreamingCodecType,
  CameraStreamingDelegate,
  HAP,
  Logger,
  PrepareStreamCallback,
  PrepareStreamRequest,
  SnapshotRequest,
  SnapshotRequestCallback,
  StreamingRequest,
  StreamRequestCallback,
  StreamRequestTypes,
  VideoInfo,
} from 'homebridge';
import { spawn, ChildProcess } from 'child_process';
import { VideoConfig } from '../configTypes';
import {
  DEFAULT_VIDEO_CONFIG,
  HOMEKIT_MAX_WIDTH,
  HOMEKIT_MAX_HEIGHT,
} from '../settings';
import { pickPort } from 'pick-port';
import { redactArgs } from '../ffmpeg/redact';
import { HttpError, LOGIN_RETRY_MS } from '../dahua/api';

interface CameraConfig {
  name: string;
  motion?: boolean;
  motionTimeout?: number;
  videoConfig?: VideoConfig;
}

interface SessionInfo {
  address: string;
  ipv6: boolean;
  videoPort: number;
  videoReturnPort: number;
  videoCryptoSuite: number;
  videoSRTP: Buffer;
  videoSSRC: number;
  audioPort: number;
  audioReturnPort: number;
  audioCryptoSuite: number;
  audioSRTP: Buffer;
  audioSSRC: number;
}

interface ActiveSession {
  sessionInfo: SessionInfo;
  videoProcess?: ChildProcess;
  timeout?: NodeJS.Timeout;
}

interface ResolutionInfo {
  width: number;
  height: number;
  videoFilter?: string;
}

export class StreamingDelegate implements CameraStreamingDelegate {
  private readonly hap: HAP;
  private readonly videoConfig: VideoConfig;
  private readonly videoProcessor: string;
  private pendingSessions: Map<string, SessionInfo> = new Map();
  private activeSessions: Map<string, ActiveSession> = new Map();
  private cachedSnapshot?: Buffer;
  private cachedSnapshotTime = 0;
  private snapshotInFlight?: Promise<Buffer>;
  private loginRejectedUntil = 0;

  constructor(
    hap: HAP,
    private readonly cameraConfig: CameraConfig,
    videoProcessor: string,
    private readonly log: Logger,
    private readonly fetchSnapshot?: () => Promise<Buffer>,
  ) {
    this.hap = hap;
    this.videoProcessor = videoProcessor;
    this.videoConfig = { ...DEFAULT_VIDEO_CONFIG, ...cameraConfig.videoConfig };
  }

  private determineResolution(request: SnapshotRequest | VideoInfo, isSnapshot: boolean): ResolutionInfo {
    let requestedWidth = request.width;
    let requestedHeight = request.height;
    const maxWidth = Math.min(this.videoConfig.maxWidth || HOMEKIT_MAX_WIDTH, HOMEKIT_MAX_WIDTH);
    const maxHeight = Math.min(this.videoConfig.maxHeight || HOMEKIT_MAX_HEIGHT, HOMEKIT_MAX_HEIGHT);

    const resolutionMode = this.videoConfig.resolutionMode || 'adaptive';
    if (!isSnapshot && resolutionMode !== 'adaptive') {
      if (resolutionMode === 'force-max') {
        requestedWidth = maxWidth;
        requestedHeight = maxHeight;
      } else if (resolutionMode === 'force-custom') {
        const cw = this.videoConfig.customWidth;
        const ch = this.videoConfig.customHeight;
        if (cw && ch) {
          requestedWidth = cw;
          requestedHeight = ch;
        }
      }
    }

    if (requestedWidth > maxWidth) requestedWidth = maxWidth;
    if (requestedHeight > maxHeight) requestedHeight = maxHeight;

    const encoder = this.videoConfig.encoder || 'software';
    const useHardware = encoder !== 'software' && !isSnapshot;
    const filters: string[] = [];

    if (this.videoConfig.hflip) filters.push('hflip');
    if (this.videoConfig.vflip) filters.push('vflip');

    if (useHardware) {
      if (encoder === 'vaapi') {
        filters.push('scale_vaapi=' +
          (requestedWidth > 0 ? `w='min(${requestedWidth},iw)'` : 'w=iw') + ':' +
          (requestedHeight > 0 ? `h='min(${requestedHeight},ih)'` : 'h=ih') +
          ':format=nv12');
      } else if (encoder === 'amf') {
        filters.push(`scale='min(${requestedWidth},iw)':'min(${requestedHeight},ih)':force_original_aspect_ratio=decrease`);
        filters.push('format=nv12');
      } else if (encoder === 'quicksync') {
        filters.push(`scale='min(${requestedWidth},iw)':'min(${requestedHeight},ih)':force_original_aspect_ratio=decrease`);
        filters.push('format=nv12');
        filters.push('hwupload=extra_hw_frames=64');
      } else if (encoder === 'nvenc') {
        filters.push(`scale='min(${requestedWidth},iw)':'min(${requestedHeight},ih)':force_original_aspect_ratio=decrease`);
        filters.push('format=nv12');
        filters.push('hwupload_cuda');
      }
    } else {
      filters.push(`scale='min(${requestedWidth},iw)':'min(${requestedHeight},ih)':force_original_aspect_ratio=decrease`);
    }

    return {
      width: requestedWidth,
      height: requestedHeight,
      videoFilter: filters.length > 0 ? filters.join(',') : undefined,
    };
  }

  async handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): Promise<void> {
    const resolution = this.determineResolution(request, true);
    this.log.info(`Snapshot request: ${request.width}x${request.height} -> ${resolution.width}x${resolution.height}`, this.cameraConfig.name);

    const now = Date.now();
    if (this.cachedSnapshot && now - this.cachedSnapshotTime < 3000) {
      callback(undefined, this.cachedSnapshot);
      return;
    }

    if (now < this.loginRejectedUntil) {
      callback(new Error('The camera rejected the login, waiting before trying again'));
      return;
    }

    // The camera's own JPEG can't be flipped here, so flipped cameras keep using FFmpeg
    const flipped = this.videoConfig.hflip || this.videoConfig.vflip;
    if (this.fetchSnapshot && this.videoConfig.nativeSnapshot !== false && !flipped) {
      try {
        // Requests that arrive while a fetch is running share it instead of asking the camera again
        this.snapshotInFlight ??= this.fetchSnapshot().finally(() => { this.snapshotInFlight = undefined; });
        const jpeg = await this.snapshotInFlight;
        this.cachedSnapshot = jpeg;
        this.cachedSnapshotTime = Date.now();
        this.log.info(`Snapshot captured from camera: ${jpeg.length} bytes`, this.cameraConfig.name);
        callback(undefined, jpeg);
        return;
      } catch (err) {
        // A rejected login would fail in FFmpeg too, and every extra failed login counts toward the camera's lockout
        if (err instanceof HttpError && err.statusCode === 401) {
          this.log.error(`Snapshot failed: the camera rejected the login (${err.message})`, this.cameraConfig.name);
          this.loginRejectedUntil = Date.now() + LOGIN_RETRY_MS;
          callback(err);
          return;
        }
        this.log.warn(`Snapshot from camera failed (${(err as Error).message}), using FFmpeg instead`, this.cameraConfig.name);
      }
    }

    const source = (this.videoConfig as any).stillImageSource || (this.videoConfig as any).source;
    if (!source) { callback(new Error('No source configured')); return; }

    const ffmpegArgs: string[] = ['-hide_banner', ...source.split(/\s+/), '-frames:v', '1'];
    if (resolution.videoFilter) ffmpegArgs.push('-vf', resolution.videoFilter);
    ffmpegArgs.push('-f', 'image2', '-');

    this.log.info(`Snapshot command: ${this.videoProcessor} ${redactArgs(ffmpegArgs.join(' '))}`, this.cameraConfig.name);
    const ffmpeg = spawn(this.videoProcessor, ffmpegArgs, { env: process.env });
    const chunks: Buffer[] = [];
    let hasError = false;

    ffmpeg.stdout.on('data', (data: Buffer) => chunks.push(data));
    ffmpeg.stderr.on('data', (data: Buffer) => { if (this.videoConfig.debug) this.log.debug(data.toString(), this.cameraConfig.name); });
    ffmpeg.on('error', (err) => { hasError = true; callback(err); });
    ffmpeg.on('close', (code) => {
      if (hasError) return;
      if (code !== 0 && code !== 8) {
        this.log.error(`Snapshot FFmpeg exited with code ${code}`, this.cameraConfig.name);
        callback(new Error(`FFmpeg exited with code ${code}`));
        return;
      }
      const snapshot = Buffer.concat(chunks);
      if (snapshot.length === 0) { callback(new Error('Empty snapshot')); return; }
      this.cachedSnapshot = snapshot;
      this.cachedSnapshotTime = Date.now();
      this.log.info(`Snapshot captured: ${snapshot.length} bytes`, this.cameraConfig.name);
      callback(undefined, snapshot);
    });

    setTimeout(() => {
      // killed only means a signal was sent, so check whether ffmpeg is actually still running
      if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) { ffmpeg.kill('SIGKILL'); this.log.warn('Snapshot timeout', this.cameraConfig.name); }
    }, 10000);
  }

  async prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): Promise<void> {
    const ipv6 = request.addressVersion === 'ipv6';
    // The return ports are both what HomeKit is told to send RTCP to and what FFmpeg binds for RTCP
    // (localrtcpport below), so the two always match
    const videoReturnPort = await pickPort({ type: 'udp', ip: ipv6 ? '::' : '0.0.0.0', reserveTimeout: 15 });
    const audioReturnPort = await pickPort({ type: 'udp', ip: ipv6 ? '::' : '0.0.0.0', reserveTimeout: 15 });

    const sessionInfo: SessionInfo = {
      address: request.targetAddress, ipv6,
      videoPort: request.video.port, videoReturnPort,
      videoCryptoSuite: request.video.srtpCryptoSuite,
      videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
      videoSSRC: this.hap.CameraController.generateSynchronisationSource(),
      audioPort: request.audio.port, audioReturnPort,
      audioCryptoSuite: request.audio.srtpCryptoSuite,
      audioSRTP: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
      audioSSRC: this.hap.CameraController.generateSynchronisationSource(),
    };

    this.pendingSessions.set(request.sessionID, sessionInfo);

    this.log.info(`Stream prepared: ${request.targetAddress}:${request.video.port}`, this.cameraConfig.name);
    callback(undefined, {
      video: { port: videoReturnPort, ssrc: sessionInfo.videoSSRC, srtp_key: request.video.srtp_key, srtp_salt: request.video.srtp_salt },
      audio: { port: audioReturnPort, ssrc: sessionInfo.audioSSRC, srtp_key: request.audio.srtp_key, srtp_salt: request.audio.srtp_salt },
    });
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    switch (request.type) {
      case StreamRequestTypes.START:
        this.startStream(request, callback);
        break;
      case StreamRequestTypes.RECONFIGURE:
        callback();
        break;
      case StreamRequestTypes.STOP:
        this.stopStream(request.sessionID);
        callback();
        break;
    }
  }

  private startStream(request: StreamingRequest, callback: StreamRequestCallback): void {
    const sessionInfo = this.pendingSessions.get(request.sessionID);
    if (!sessionInfo) { callback(new Error('Session not found')); return; }
    this.pendingSessions.delete(request.sessionID);

    if (!('video' in request)) { callback(new Error('Invalid request')); return; }

    const resolution = this.determineResolution(request.video, false);
    let bitrate = request.video.max_bit_rate;
    // HomeKit usually opens a stream at ~300 kbps and RECONFIGURE is not handled, so allow a floor
    if (this.videoConfig.minBitrate && bitrate < this.videoConfig.minBitrate) bitrate = this.videoConfig.minBitrate;
    if (this.videoConfig.maxBitrate && bitrate > this.videoConfig.maxBitrate) bitrate = this.videoConfig.maxBitrate;

    this.log.info(`Starting stream: ${resolution.width}x${resolution.height} ${bitrate}kbps`, this.cameraConfig.name);

    const encoder = this.videoConfig.encoder || 'software';
    const encoderMap: Record<string, string> = {
      vaapi: 'h264_vaapi', amf: 'h264_amf', quicksync: 'h264_qsv',
      nvenc: 'h264_nvenc', videotoolbox: 'h264_videotoolbox', v4l2: 'h264_v4l2m2m',
    };
    const vcodec = encoderMap[encoder] || 'libx264';

    this.log.info(`Video encoder: ${vcodec} (${encoder})`, this.cameraConfig.name);

    const source = (this.videoConfig as any).source;
    if (!source) { callback(new Error('No source configured')); return; }

    const ffmpegArgs = this.buildFfmpegArgs(source, sessionInfo, resolution, bitrate, vcodec, encoder, request);
    this.log.info(`FFmpeg command: ${this.videoProcessor} ${redactArgs(ffmpegArgs)}`, this.cameraConfig.name);

    if (this.videoConfig.audio) {
      const copyAudio = this.videoConfig.copyAudio !== false;
      this.log.info(`Audio: ${copyAudio ? 'copy (passthrough)' : 'transcode'}`, this.cameraConfig.name);
    }

    const args = ffmpegArgs.split(/\s+/).filter(a => a.length > 0);
    const ffmpeg = spawn(this.videoProcessor, args, { env: process.env });
    this.activeSessions.set(request.sessionID, { sessionInfo, videoProcess: ffmpeg });

    ffmpeg.stderr?.on('data', (data: Buffer) => {
      if (this.videoConfig.debug) {
        data.toString().split('\n').filter(l => l.length > 0).forEach(l => this.log.debug(`[FFmpeg] ${l}`, this.cameraConfig.name));
      }
    });

    ffmpeg.on('error', (err) => { this.log.error(`FFmpeg error: ${err.message}`, this.cameraConfig.name); this.stopStream(request.sessionID); });
    ffmpeg.on('close', (code) => { if (code !== 0 && code !== null) this.log.info(`FFmpeg exited with code ${code}`, this.cameraConfig.name); this.stopStream(request.sessionID); });

    callback();
  }

  private buildFfmpegArgs(
    source: string,
    sessionInfo: SessionInfo,
    resolution: ResolutionInfo,
    bitrate: number,
    vcodec: string,
    encoder: string,
    request: StreamingRequest,
  ): string {
    const mtu = this.videoConfig.packetSize || 1316;
    const qualityProfile = this.videoConfig.qualityProfile;
    let encoderOptions = '';
    let gopSize = 0;
    let bframes = -1;

    if (vcodec === 'libx264') {
      encoderOptions = '-preset ultrafast -tune zerolatency';
    } else if (vcodec === 'h264_vaapi') {
      if (qualityProfile === 'speed') { encoderOptions = '-quality 1'; gopSize = 25; bframes = 0; }
      else if (qualityProfile === 'quality') { encoderOptions = '-quality 7'; gopSize = 13; bframes = 2; }
      else if (qualityProfile === 'balanced') { encoderOptions = '-quality 4'; gopSize = 19; bframes = 0; }
      // No profile set: still turn B-frames off. The VAAPI default uses them, and HomeKit live view
      // then stalls until the next keyframe whenever a reference frame arrives late
      else { bframes = 0; }
    } else if (vcodec === 'h264_amf') {
      encoderOptions = `-usage transcoding${qualityProfile ? ` -quality ${qualityProfile}` : ''}`;
      if (qualityProfile === 'speed') { gopSize = 25; bframes = 0; }
      else if (qualityProfile === 'quality') { gopSize = 13; bframes = 2; }
      else if (qualityProfile === 'balanced') { gopSize = 19; bframes = 0; }
    } else if (vcodec === 'h264_qsv') {
      const presetMap: Record<string, string> = { speed: 'veryfast', quality: 'slow', balanced: 'medium' };
      encoderOptions = `-preset ${presetMap[qualityProfile || ''] || 'medium'}`;
    } else if (vcodec.includes('nvenc')) {
      const presetMap: Record<string, string> = { speed: '-preset p1 -tune ll', quality: '-preset p7 -tune hq', balanced: '-preset p4 -tune ll' };
      encoderOptions = presetMap[qualityProfile || ''] || '-preset p4 -tune ll';
    }

    if (!('video' in request)) throw new Error('No video info in request');

    let ffmpegArgs = '';

    // Hardware accel init
    if (encoder === 'vaapi') {
      ffmpegArgs += `-hwaccel vaapi -hwaccel_device ${this.videoConfig.hwaccelDevice || '/dev/dri/renderD128'} -hwaccel_output_format vaapi `;
    } else if (encoder === 'quicksync') {
      ffmpegArgs += '-init_hw_device qsv=hw ';
    } else if (encoder === 'nvenc') {
      ffmpegArgs += '-init_hw_device cuda=cu:0 ';
    }

    ffmpegArgs += source;

    const isHW = encoder !== 'software';
    const pixFmt = isHW ? '' : ' -pix_fmt yuv420p';
    const colorRange = (isHW && encoder !== 'vaapi') ? ' -color_range mpeg' : '';
    const gopParam = gopSize > 0 ? ` -g ${gopSize}` : '';
    const bframeParam = bframes >= 0 ? ` -bf ${bframes}` : '';

    ffmpegArgs += ` -an -sn -dn -codec:v ${vcodec}${pixFmt}${colorRange}` +
      `${resolution.videoFilter ? ` -filter:v ${resolution.videoFilter}` : ''}` +
      `${encoderOptions ? ` ${encoderOptions}` : ''}${bframeParam}${gopParam}` +
      `${bitrate > 0 ? ` -b:v ${bitrate}k` : ''}` +
      ` -payload_type ${'pt' in request.video ? request.video.pt : 99}`;

    ffmpegArgs += ` -ssrc ${sessionInfo.videoSSRC} -f rtp` +
      ` -srtp_out_suite AES_CM_128_HMAC_SHA1_80` +
      ` -srtp_out_params ${sessionInfo.videoSRTP.toString('base64')}` +
      ` srtp://${sessionInfo.address}:${sessionInfo.videoPort}?rtcpport=${sessionInfo.videoPort}&localrtcpport=${sessionInfo.videoReturnPort}&pkt_size=${mtu}`;

    // Audio
    if (this.videoConfig.audio && 'audio' in request) {
      if (request.audio.codec === AudioStreamingCodecType.OPUS || request.audio.codec === AudioStreamingCodecType.AAC_ELD) {
        const copyAudio = this.videoConfig.copyAudio !== false;
        if (copyAudio) {
          // Pass audio through without transcoding
          ffmpegArgs += ' -vn -sn -dn -codec:a copy -flags +global_header -f null';
        } else {
          // Transcode to AAC-ELD
          ffmpegArgs += ` -vn -sn -dn` +
            (request.audio.codec === AudioStreamingCodecType.OPUS
              ? ` -codec:a libopus -application lowdelay -frame_duration ${request.audio.packet_time}`
              : ' -codec:a libfdk_aac -profile:a aac_eld') +
            ' -flags +global_header -f null';
        }
        // Over cellular HomeKit asks for 60 ms Opus frames, which do not fit in 188 byte packets
        const audioPacketSize = !copyAudio && request.audio.codec === AudioStreamingCodecType.OPUS ? 1316 : 188;
        ffmpegArgs += ` -ar ${request.audio.sample_rate}k -b:a ${request.audio.max_bit_rate}k` +
          ` -ac ${request.audio.channel} -payload_type ${'pt' in request.audio ? request.audio.pt : 110}`;

        ffmpegArgs += ` -ssrc ${sessionInfo.audioSSRC} -f rtp` +
          ` -srtp_out_suite AES_CM_128_HMAC_SHA1_80` +
          ` -srtp_out_params ${sessionInfo.audioSRTP.toString('base64')}` +
          ` srtp://${sessionInfo.address}:${sessionInfo.audioPort}?rtcpport=${sessionInfo.audioPort}&localrtcpport=${sessionInfo.audioReturnPort}&pkt_size=${audioPacketSize}`;
      }
    }

    ffmpegArgs += ` -loglevel level${this.videoConfig.debug ? '+verbose' : ''}`;

    return ffmpegArgs;
  }

  private stopStream(sessionID: string): void {
    const session = this.activeSessions.get(sessionID);
    if (!session) return;
    this.log.info('Stopping stream', this.cameraConfig.name);
    if (session.videoProcess) session.videoProcess.kill('SIGKILL');
    if (session.timeout) clearTimeout(session.timeout);
    this.activeSessions.delete(sessionID);
  }

  stopAllStreams(): void {
    for (const sessionID of this.activeSessions.keys()) this.stopStream(sessionID);
  }
}
