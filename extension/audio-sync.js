// One graph per element: browsers do not allow detaching/recreating a
// MediaElementAudioSourceNode. Bypass keeps the undelayed path connected.
globalThis.VsrAudioSync ||= class VsrAudioSync {
  constructor() {
    this.graphs = new WeakMap();
    this.graph = null;
    this.samples = [];
    this.latencySamples = [];
    this.latency = null;
    this.latencySampledAt = -Infinity;
    this.latencyContext = null;
    this.error = null;
    this.target = null;
    this.transitionEnd = 0;
  }
  async attach(video) {
    this.bypass();
    this.error = null;
    let graph = this.graphs.get(video);
    if (!graph) {
      let context;
      try {
        // Check actual origin cleanliness before irreversibly routing audio.
        // A CORS-restricted MediaElementAudioSourceNode would output silence.
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(video, 0, 0, 1, 1);
        ctx.getImageData(0, 0, 1, 1);
        context = new AudioContext({ latencyHint: "interactive" });
        const delay = context.createDelay(1);
        const dry = context.createGain(),
          buffered = context.createGain();
        buffered.gain.value = 0;
        const source = context.createMediaElementSource(video);
        source.connect(dry).connect(context.destination);
        source.connect(delay).connect(buffered).connect(context.destination);
        graph = { context, source, delay, dry, buffered };
        this.graphs.set(video, graph);
      } catch (error) {
        // Vivaldi and some sites already route the media element through
        // their own audio graph. A separate context can still measure the
        // device path without connecting to or changing that audio.
        this.error = error.message;
        this.graph = null;
        this.latencySamples = [];
        this.latency = null;
        this.latencySampledAt = -Infinity;
        try {
          context ??= new AudioContext({ latencyHint: "interactive" });
          this.latencyContext = context;
          await context.resume();
        } catch {
          this.latencyContext = null;
          context?.close().catch(() => {});
        }
        return false;
      }
    }
    if (this.graph !== graph) {
      this.latencySamples = [];
      this.latency = null;
      this.latencySampledAt = -Infinity;
    }
    this.graph = graph;
    await graph.context.resume();
    if (graph.context.state !== "running")
      throw new Error("Audio needs a playback gesture.");
  }
  update(mediaAgeMs) {
    if (this.target !== null || !Number.isFinite(mediaAgeMs)) return;
    this.samples.push(Math.max(0, mediaAgeMs));
    if (this.samples.length < 16) return;
    this.samples.sort((a, b) => a - b);
    // Choose once per enable, with room for short processing stalls.
    const budget = Math.min(0.18, this.samples[14] / 1000 + 0.04);
    this.target = Math.max(0, budget - this.outputLatency());
    if (!this.graph) {
      // Native audio cannot follow the buffer. Bound the extra picture lag.
      this.target = Math.min(this.target, 0.05);
    } else if (this.target > 0) {
      const { context, delay } = this.graph;
      // Switch between taps without moving the audible delay line (which
      // changes pitch). Only the two gains move during the short transition.
      delay.delayTime.setValueAtTime(this.target, context.currentTime);
      this.crossfade(true);
    }
  }
  crossfade(useBuffer) {
    const { context, dry, buffered } = this.graph;
    const now = context.currentTime;
    this.transitionEnd = now + 0.015;
    dry.gain.cancelAndHoldAtTime(now);
    buffered.gain.cancelAndHoldAtTime(now);
    dry.gain.linearRampToValueAtTime(useBuffer ? 0 : 1, this.transitionEnd);
    buffered.gain.linearRampToValueAtTime(useBuffer ? 1 : 0, this.transitionEnd);
  }
  bufferReady() {
    return (
      this.target !== null &&
      (!this.graph || this.graph.context.currentTime >= this.transitionEnd)
    );
  }
  presentationLatency() {
    return this.outputLatency() + (this.target ?? 0);
  }
  outputLatency() {
    const c = this.graph?.context || this.latencyContext;
    if (!c) return 0;
    // Chromium initially reports zero until the device clock is available.
    // Do not turn that missing estimate into a long, slowly corrected bias.
    if (!(c.outputLatency > 0)) return this.latency ?? c.baseLatency;
    const measured = c.baseLatency + (c.outputLatency || 0),
      now = performance.now();
    if (now - this.latencySampledAt < 10) return this.latency;
    const elapsed = (now - this.latencySampledAt) / 1000;
    this.latencySampledAt = now;
    if (this.latency === null || Math.abs(measured - this.latency) > 0.08) {
      this.latency = measured;
      this.latencySamples = [];
    }
    this.latencySamples.push(measured);
    if (this.latencySamples.length > 31) this.latencySamples.shift();
    const sorted = [...this.latencySamples].sort((a, b) => a - b),
      target = sorted[Math.floor(sorted.length / 2)];
    // Device estimates can move by an audio block. Follow drift rather than
    // moving video deadlines back and forth with each individual estimate.
    const step = elapsed * 0.005;
    this.latency += Math.max(-step, Math.min(step, target - this.latency));
    return this.latency;
  }
  presentationTime(video, mediaTime = video.currentTime) {
    return mediaTime - this.presentationLatency() * video.playbackRate;
  }
  bypass() {
    if (this.graph && this.target > 0) this.crossfade(false);
    this.latencyContext?.close().catch(() => {});
    this.latencyContext = null;
    this.target = null;
    this.samples = [];
  }
  stats() {
    const g = this.graph;
    return g
      ? {
          state: g.context.state,
          delay_ms: this.bufferReady() ? (this.target || 0) * 1000 : 0,
          target_ms: (this.target || 0) * 1000,
          base_latency_ms: g.context.baseLatency * 1000,
          output_latency_ms: (g.context.outputLatency || 0) * 1000,
          filtered_output_path_ms: this.outputLatency() * 1000,
        }
      : {
          state: "unattached",
          delay_ms: 0,
          error: this.error || "",
          base_latency_ms: (this.latencyContext?.baseLatency || 0) * 1000,
          output_latency_ms: (this.latencyContext?.outputLatency || 0) * 1000,
          filtered_output_path_ms: this.outputLatency() * 1000,
        };
  }
};
