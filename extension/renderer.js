// Runs beside the extension socket, with a canvas owned by the visible bridge.
// GPU decoder frames never cross an origin/agent-cluster boundary.
class VsrWorkerRenderer {
  constructor(canvas, send) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d", { alpha: true });
    this.send = send;
    this.pictures = [];
    this.decodes = new Map();
    this.sequence = 0;
    this.epoch = 0;
    this.clock = null;
    this.decoder = null;
    this.configuring = null;
    this.key = "";
    this.lastPaint = 0;
    this.lastMediaTime = -Infinity;
    this.lastRaf = performance.now();
    this.handle = setTimeout(() => this.present(performance.now()), 2);
  }
  reset(epoch) {
    this.epoch = epoch;
    this.clock = null;
    for (const p of this.pictures) p.image.close();
    this.pictures.length = 0;
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.lastPaint = 0;
    this.lastMediaTime = -Infinity;
  }
  updateClock(clock) {
    if (clock.epoch !== this.epoch) this.reset(clock.epoch);
    this.clock = clock;
    // The presentation loop uses a timer rather than worker rAF: missed
    // animation-frame ticks delayed eligible frames and caused catch-up bursts.
    if (clock.visible && performance.now() - this.lastRaf > 100) {
      clearTimeout(this.handle);
      this.handle = setTimeout(() => this.present(performance.now()), 1);
    }
  }
  async configureDecoder(stats, key) {
    this.decoder?.close();
    this.decodes.clear();
    this.decoder = null;
    this.key = "";
    const config = {
      codec: stats.codec,
      codedWidth: stats.width,
      codedHeight: stats.height,
      hardwareAcceleration: "prefer-hardware",
      optimizeForLatency: true,
    };
    // Do not silently fall back to software AV1 decoding: decoding 4K/5K
    // enhancement frames with dav1d saturates the CPU and drops frames.
    let supported = false;
    try {
      supported = Boolean((await VideoDecoder.isConfigSupported(config)).supported);
    } catch {}
    if (!supported)
      throw new Error(
        "Hardware AV1 decoding is unavailable. Set LIBVA_DRIVER_NAME=nvidia and restart the browser; software decoding is disabled.",
      );
    const decoder = new VideoDecoder({
      output: (frame) => {
        const done = this.decodes.get(frame.timestamp);
        this.decodes.delete(frame.timestamp);
        if (done) done(frame);
        else frame.close();
      },
      error: (error) =>
        this.send({
          type: "error",
          message: `Hardware video decoding failed: ${error.message}`,
        }),
    });
    try {
      decoder.configure(config);
    } catch (error) {
      decoder.close();
      throw new Error(`Hardware AV1 decoder configuration failed: ${error.message}`);
    }
    this.decoder = decoder;
    this.key = key;
  }
  async decode(bytes, stats, meta, socketMs, receivedWall) {
    const finish = (image) => {
      const decodedWall = performance.timeOrigin + performance.now();
      const p = {
        image,
        stats,
        ...meta,
        readyWall: decodedWall,
        timings: {
          capture_ms: meta.captureMs,
          input_handoff_ms: meta.inputHandoffMs,
          encoder_handoff_ms: meta.encoderHandoffMs,
          encode_ms: meta.encodeMs,
          socket_ms: socketMs,
          decoder_handoff_ms: 0,
          decode_ms: decodedWall - receivedWall,
          service_ms: stats.service_ms,
          inference_ms: stats.inference_ms,
          input_decode_ms: stats.input_decode_ms,
          upload_ms: stats.upload_ms,
          output_encode_ms: stats.output_encode_ms,
          frame_age_ms: decodedWall - meta.captureStart,
        },
      };
      this.send({
        type: "decoded",
        stats,
        meta,
        timings: p.timings,
        decodedWall,
      });
      if (meta.epoch !== this.epoch || !this.clock?.visible) {
        image.close();
        return;
      }
      this.pictures.push(p);
      this.pictures.sort((a, b) => a.mediaTime - b.mediaTime);
      if (
        this.pictures.length > 32 ||
        this.pictures.reduce(
          (n, x) => n + x.stats.width * x.stats.height * 4,
          0,
        ) >
          1024 * 1024 * 1024
      )
        this.send({
          type: "error",
          message: "Audio output buffering exceeds the picture memory budget.",
        });
    };
    if (stats.format !== "av1") {
      const d = new ImageDecoder({ data: bytes, type: "image/jpeg" });
      try {
        const { image } = await d.decode();
        finish(image);
      } finally {
        d.close();
      }
      return;
    }
    const key = `${stats.codec}/${stats.width}/${stats.height}`;
    while (key !== this.key || this.configuring) {
      const configuring =
        this.configuring ||
        (this.configuring = this.configureDecoder(stats, key));
      try {
        await configuring;
      } catch (error) {
        this.key = "";
        throw error;
      } finally {
        if (this.configuring === configuring) this.configuring = null;
      }
    }
    if (!this.decoder) throw new Error("Video decoder is not configured.");
    const timestamp = ++this.sequence;
    this.decodes.set(timestamp, finish);
    this.decoder.decode(
      new EncodedVideoChunk({ type: "key", timestamp, data: bytes }),
    );
  }
  present(time) {
    this.lastRaf = performance.now();
    const c = this.clock;
    this.handle = setTimeout(
      () => this.present(performance.now()),
      c?.visible && this.pictures.length ? 1 : 4,
    );
    const now = performance.timeOrigin + performance.now();
    if (!c?.visible) return;
    const audible =
      ((now - c.phaseWall) * c.rate) / 1000 - (c.latencyMs * c.rate) / 1000;
    let selected;
    while (this.pictures.length && this.pictures[0].mediaTime <= audible) {
      selected?.image.close();
      selected = this.pictures.shift();
    }
    if (!selected) {
      if (this.lastPaint && now - this.lastPaint > 500) {
        this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.lastPaint = 0;
      }
      return;
    }
    const p = selected;
    if (
      p.epoch !== this.epoch ||
      p.mediaTime <= this.lastMediaTime ||
      now - p.captureStart > 500
    ) {
      p.image.close();
      return;
    }
    if (
      this.canvas.width !== p.stats.width ||
      this.canvas.height !== p.stats.height
    ) {
      this.canvas.width = p.stats.width;
      this.canvas.height = p.stats.height;
    }
    const begin = performance.now();
    this.context.drawImage(p.image, 0, 0);
    p.image.close();
    this.lastPaint = now;
    this.lastMediaTime = p.mediaTime;
    Object.assign(p.timings, {
      canvas_submit_ms: performance.now() - begin,
      raf_lateness_ms: begin - time,
      presentation_wait_ms: now - p.readyWall,
      presentation_age_ms: now - p.captureStart,
      estimated_av_error_ms:
        ((audible - p.mediaTime) * 1000) / c.rate + c.latencyMs - c.audioPathMs,
      audio_path_ms: c.audioPathMs,
      reported_audio_path_ms: c.reportedLatencyMs,
    });
    this.send({
      type: "presented",
      stats: p.stats,
      epoch: p.epoch,
      mediaTime: p.mediaTime,
      presentedWall: now,
      timings: p.timings,
    });
  }
  close() {
    clearTimeout(this.handle);
    this.reset(this.epoch);
    this.decoder?.close();
    this.decodes.clear();
  }
}
