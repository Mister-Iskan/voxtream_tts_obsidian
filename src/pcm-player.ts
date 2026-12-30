import wsola from "@audio/stretch-wsola";
import { AudioQueueItem, clampPlaybackRate } from "./types";

const START_LEAD_SECONDS = 0.015;

interface PcmPacket {
  requestId: string;
  sentenceIndex: number;
  buffer: AudioBuffer;
  offset: number;
  scheduled: { source: AudioBufferSourceNode; start: number; end: number } | null;
}

export class PcmPlayer {
  private output: { context: AudioContext; gain: GainNode } | null = null;
  private packets: PcmPacket[] = [];
  private rate = 1;
  private volume = 1;
  private paused = false;
  private skipIndex = -1;
  private streamWindow = 0;
  private bufferTarget = 0;
  private cancelActivation?: () => void;

  constructor(
    private readonly onConsumed: (requestId: string) => void,
    private readonly onChange: () => void,
    private readonly createContext: () => AudioContext = () => new AudioContext()
  ) {}

  async activate(): Promise<void> {
    this.cancelActivation?.();
    if (!this.output) {
      const context = this.createContext();
      const gain = context.createGain();
      gain.gain.value = this.volume;
      gain.connect(context.destination);
      this.output = { context, gain };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Promise<void>((resolve, reject) => {
      this.cancelActivation = resolve;
      timer = setTimeout(() => reject(new Error("Audio timeout")), 10_000);
    });
    const cancel = this.cancelActivation;
    try {
      await Promise.race([this.output.context.resume(), pending]);
    } finally {
      clearTimeout(timer);
      if (this.cancelActivation === cancel) this.cancelActivation = undefined;
    }
  }

  beginStream(windowPackets: number): void {
    this.streamWindow = windowPackets;
    this.bufferTarget = 0.72;
  }

  finishStream(): void {
    this.streamWindow = 0;
    this.bufferTarget = 0;
    this.schedule();
  }

  get scheduled(): boolean {
    return this.packets.some((packet) => packet.scheduled !== null);
  }

  enqueue(item: AudioQueueItem): void {
    if (!this.output) throw new Error("Аудиовыход не запущен.");
    if (item.sentenceIndex <= this.skipIndex) {
      this.onConsumed(item.requestId);
      return;
    }
    const bytes = new DataView(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength);
    const buffer = this.output.context.createBuffer(1, bytes.byteLength / 2, item.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = bytes.getInt16(index * 2, true) / 32768;
    }
    this.packets.push({
      requestId: item.requestId, sentenceIndex: item.sentenceIndex, buffer, offset: 0, scheduled: null
    });
    this.schedule();
    this.onChange();
  }

  get sentenceIndex(): number | null {
    const now = this.output?.context.currentTime ?? 0;
    return this.packets.find((packet) => !packet.scheduled || packet.scheduled.end > now)?.sentenceIndex ?? null;
  }

  get playbackRate(): number {
    return this.rate;
  }

  get outputVolume(): number {
    return this.volume;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  setRate(requestedRate: number): void {
    const rate = clampPlaybackRate(requestedRate);
    if (rate === this.rate) return;
    this.unschedule();
    this.rate = rate;
    this.schedule();
  }

  setVolume(volume: number): void {
    this.volume = Math.min(1, Math.max(0, volume));
    if (this.output) this.output.gain.gain.value = this.volume;
  }

  pause(): void {
    this.paused = true;
    this.unschedule();
    this.suspend();
    this.onChange();
  }

  resume(): void {
    this.paused = false;
    this.schedule();
    this.onChange();
  }

  skipThrough(sentenceIndex: number): void {
    this.skipIndex = Math.max(this.skipIndex, sentenceIndex);
    this.unschedule();
    this.schedule();
    this.onChange();
  }

  clear(): void {
    this.cancelActivation?.();
    for (const packet of this.packets) this.detach(packet);
    this.packets = [];
    this.streamWindow = 0;
    this.bufferTarget = 0;
    this.paused = false;
    this.skipIndex = -1;
    this.suspend();
  }

  dispose(): void {
    const output = this.output;
    this.output = null;
    this.clear();
    if (output) {
      output.gain.disconnect();
      void output.context.close().catch(() => undefined);
    }
  }

  private suspend(): void {
    if (this.output) void this.output.context.suspend().catch(() => undefined);
  }

  private unschedule(): void {
    const now = this.output?.context.currentTime ?? 0;
    this.packets = this.packets.filter((packet) => {
      const scheduled = packet.scheduled;
      this.detach(packet);
      if (packet.sentenceIndex <= this.skipIndex || (scheduled && scheduled.end <= now)) {
        this.onConsumed(packet.requestId);
        return false;
      }
      if (!scheduled) return true;
      const playedFraction = Math.max(0, now - scheduled.start) / (scheduled.end - scheduled.start);
      packet.offset += playedFraction * (packet.buffer.duration - packet.offset);
      return true;
    });
  }

  private detach(packet: PcmPacket): void {
    const scheduled = packet.scheduled;
    if (!scheduled) return;
    packet.scheduled = null;
    scheduled.source.onended = null;
    scheduled.source.stop();
    scheduled.source.disconnect();
  }

  private playbackBuffer(context: AudioContext, packet: PcmPacket): { buffer: AudioBuffer; offset: number } {
    if (this.rate === 1) return { buffer: packet.buffer, offset: packet.offset };
    const sampleRate = packet.buffer.sampleRate;
    const firstSample = Math.min(packet.buffer.length - 1, Math.round(packet.offset * sampleRate));
    const samples = packet.buffer.getChannelData(0).subarray(firstSample);
    const shortened = compressSpeech(samples, sampleRate, this.rate);
    const buffer = context.createBuffer(1, shortened.length, sampleRate);
    buffer.getChannelData(0).set(shortened);
    return { buffer, offset: 0 };
  }

  private schedule(): void {
    if (!this.output || this.paused) return;
    if (this.bufferTarget > 0) {
      const seconds = this.packets.reduce((total, packet) => total + packet.buffer.duration - packet.offset, 0);
      if (this.packets.length < this.streamWindow && seconds < this.bufferTarget * this.rate) return;
      this.bufferTarget = 0;
    }
    const { context, gain } = this.output;
    let tail: number | null = null;
    for (const packet of this.packets) {
      if (packet.scheduled) {
        tail = packet.scheduled.end;
        continue;
      }
      const { buffer, offset } = this.playbackBuffer(context, packet);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      const now = context.currentTime;
      const start: number = tail !== null && tail >= now ? tail : now + START_LEAD_SECONDS;
      const end = start + buffer.duration - offset;
      packet.scheduled = { source, start, end };
      source.onended = () => {
        if (packet.scheduled?.source !== source) return;
        packet.scheduled = null;
        source.disconnect();
        this.packets = this.packets.filter((pending) => pending !== packet);
        if (!this.packets.length && this.streamWindow) this.bufferTarget = 1.44;
        this.onConsumed(packet.requestId);
        this.onChange();
      };
      source.start(start, offset);
      tail = end;
    }
  }
}

function compressSpeech(samples: Float32Array, sampleRate: number, rate: number): Float32Array {
  const shortened = wsola(samples, { factor: 1 / rate, sampleRate });
  const edgeLength = Math.min(Math.round(sampleRate * 0.008), Math.floor(shortened.length / 2));
  for (let distance = 0; distance < edgeLength; distance += 1) {
    const outputIndex = shortened.length - 1 - distance;
    const sourceIndex = samples.length - 1 - distance;
    const weight = distance / edgeLength;
    shortened[outputIndex] = shortened[outputIndex] * weight + samples[sourceIndex] * (1 - weight);
  }
  return shortened;
}
