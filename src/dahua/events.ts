import { Logger } from 'homebridge';
import { DahuaCameraApi } from './api';

export type MotionEventCallback = (eventType: string, active: boolean) => void;

/**
 * Dahua camera event stream handler
 * Connects directly to the camera's event manager CGI
 * Format: Code=VideoMotion;action=Start;index=0
 */
export class DahuaCameraEvents {
  private eventStream: { close: () => void } | null = null;
  private buffer = '';
  private connected = false;
  private callbacks: MotionEventCallback[] = [];
  private readonly debug: boolean;

  constructor(
    private readonly api: DahuaCameraApi,
    private readonly log: Logger,
    debug = false,
  ) {
    this.debug = debug;
  }

  start(): void {
    if (this.eventStream) return;

    this.log.info('🎬 Starting camera event stream...');
    const eventCodes = 'VideoMotion,CrossLineDetection,CrossRegionDetection,AlarmLocal,VideoLoss,VideoBlind';
    const path = `/cgi-bin/eventManager.cgi?action=attach&codes=[${eventCodes}]&heartbeat=5`;

    this.eventStream = this.api.openEventStream(
      path,
      (chunk) => this.handleChunk(chunk),
      (err) => this.log.error(`Event stream error: ${err.message}`),
      () => this.log.debug('Event stream closed'),
    );
  }

  stop(): void {
    if (this.eventStream) {
      this.log.info('Stopping camera event stream');
      this.eventStream.close();
      this.eventStream = null;
    }
  }

  onMotion(callback: MotionEventCallback): void {
    this.callbacks.push(callback);
  }

  private handleChunk(chunk: string): void {
    if (!this.connected && chunk.length > 0) {
      this.connected = true;
      this.log.info('✅ Event stream connected and receiving data');
    }

    this.buffer += chunk;
    const eventRegex = /Code=([^;]+);action=([^;]+);index=(\d+)/g;
    let match;
    let consumed = 0;

    while ((match = eventRegex.exec(this.buffer)) !== null) {
      this.parseEvent(match[1], match[2]);
      consumed = eventRegex.lastIndex;
    }

    // Drop what has been handled. The rest is heartbeats and event data, so keep only enough of the end
    // to complete a Code= line that was split between two chunks
    this.buffer = this.buffer.substring(consumed).slice(-1024);
  }

  private parseEvent(eventType: string, action: string): void {
    const supported = ['VideoMotion', 'CrossLineDetection', 'CrossRegionDetection', 'AlarmLocal'];
    if (!supported.includes(eventType)) {
      if (this.debug) this.log.debug(`Ignoring event: ${eventType}`);
      return;
    }

    const active = action.toLowerCase() === 'start';
    this.log.info(`🚨 Motion event: type=${eventType}, active=${active}`);

    for (const cb of this.callbacks) {
      try { cb(eventType, active); } catch (err) { this.log.error(`Error in motion callback: ${err}`); }
    }
  }
}
