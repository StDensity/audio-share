import { vi } from "vitest";

export class FakeTrack {
  kind = "audio";
  ended = false;
  onended: (() => void) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  end(): void {
    this.ended = true;
    this.onended?.();
    for (const listener of this.listeners.get("ended") || []) listener(new Event("ended"));
  }
}

export class FakeStream {
  readonly tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = [new FakeTrack()]) {
    this.tracks = tracks;
  }
}

type Handler = ((event: unknown) => void) | null;

export class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static autoGather = true;
  static offerSdp =
    "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n";
  static statsReport: unknown = null;

  config: RTCConfiguration;
  transceivers: Array<{ kind: string; init: RTCRtpTransceiverInit; codecs?: unknown }> = [];
  iceGatheringState: RTCIceGatheringState = "new";
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  signalingState: RTCSignalingState = "stable";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  closed = false;
  createdOffer = false;
  candidatesAdded: unknown[] = [];
  handlers = new Map<string, Set<EventListener>>();
  onicecandidate: Handler = null;
  onicegatheringstatechange: Handler = null;
  ontrack: Handler = null;
  onconnectionstatechange: Handler = null;
  oniceconnectionstatechange: Handler = null;
  createOfferImpl: () => Promise<{ type: string; sdp: string }> = async () => ({
    type: "offer",
    sdp: FakePeerConnection.offerSdp,
  });
  setLocalDescriptionImpl: ((description: { type: string; sdp: string }) => Promise<void>) | null = null;
  setRemoteDescriptionImpl: ((description: { type: string; sdp: string }) => Promise<void>) | null = null;
  getStatsImpl: () => Promise<unknown> = async () => FakePeerConnection.statsReport;

  constructor(config: RTCConfiguration) {
    this.config = config;
    FakePeerConnection.instances.push(this);
  }

  addTransceiver(kind: string, init: RTCRtpTransceiverInit = {}) {
    const transceiver: { kind: string; init: RTCRtpTransceiverInit; codecs?: unknown; setCodecPreferences: (codecs: unknown) => void } = {
      kind,
      init,
      setCodecPreferences: (codecs: unknown) => {
        transceiver.codecs = codecs;
      },
    };
    this.transceivers.push(transceiver);
    return transceiver;
  }

  addEventListener(type: string, listener: EventListener): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.handlers.get(type)?.delete(listener);
  }

  dispatch(type: string, event: unknown): void {
    const prop = (this as unknown as Record<string, Handler>)[`on${type}`];
    if (typeof prop === "function") prop.call(this, event);
    for (const listener of this.handlers.get(type) || []) listener(event as Event);
  }

  async createOffer() {
    this.createdOffer = true;
    return this.createOfferImpl();
  }

  async setLocalDescription(description: { type: string; sdp: string }) {
    if (this.setLocalDescriptionImpl) await this.setLocalDescriptionImpl(description);
    this.localDescription = description;
    this.signalingState = "have-local-offer";
    if (FakePeerConnection.autoGather) {
      queueMicrotask(() => {
        if (this.closed || this.iceGatheringState === "complete") return;
        this.completeIceGathering();
      });
    }
  }

  async setRemoteDescription(description: { type: string; sdp: string }) {
    if (this.setRemoteDescriptionImpl) await this.setRemoteDescriptionImpl(description);
    this.remoteDescription = description;
    this.signalingState = "stable";
  }

  async addIceCandidate(candidate: unknown) {
    this.candidatesAdded.push(candidate);
  }

  async getStats() {
    return this.getStatsImpl();
  }

  completeIceGathering(): void {
    this.iceGatheringState = "complete";
    this.dispatch("icegatheringstatechange", {});
  }

  emitCandidate(candidate: unknown): void {
    this.dispatch("icecandidate", { candidate });
  }

  emitTrack(stream: FakeStream, track: FakeTrack = stream.tracks[0]): void {
    this.dispatch("track", { streams: [stream], track });
  }

  setConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.dispatch("connectionstatechange", {});
  }

  setIceConnectionState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.dispatch("iceconnectionstatechange", {});
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

export function fakeAudioElement(): {
  audio: HTMLAudioElement;
  events: Map<string, Set<EventListener>>;
  fire: (type: string) => void;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
} {
  const events = new Map<string, Set<EventListener>>();
  const audio = {
    paused: true,
    ended: false,
    error: null as unknown,
    currentTime: 0,
    volume: 1,
    src: "",
    srcObject: null as unknown,
    buffered: { length: 0 },
    play: vi.fn(async () => {
      audio.paused = false;
      fire("playing");
    }),
    pause: vi.fn(() => {
      audio.paused = true;
    }),
    load: vi.fn(),
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (!events.has(type)) events.set(type, new Set());
      events.get(type)!.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      events.get(type)?.delete(listener);
    }),
    getAttribute: vi.fn((name: string) => (name === "src" ? audio.src || null : null)),
    removeAttribute: vi.fn((name: string) => {
      if (name === "src") audio.src = "";
    }),
  };
  const fire = (type: string) => {
    for (const listener of events.get(type) || []) listener(new Event(type));
  };
  return { audio: audio as unknown as HTMLAudioElement, events, fire, play: audio.play, pause: audio.pause };
}
