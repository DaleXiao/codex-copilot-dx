(() => {
  const script = new URL(document.currentScript.src);
  const pitStop = script.pathname === "/tool-activity-pit-stop.js";
  const sceneWidth = pitStop ? 1280 : 1600, sceneHeight = pitStop ? 640 : 1000;
  const crop = pitStop ? { x: 0, y: 0, width: sceneWidth, height: sceneHeight } : { x: 224, y: 96, width: 1120, height: 880 };
  const packedWidth = crop.width * 1.5;
  function asset(extension) {
    const url = new URL(script);
    url.pathname = script.pathname.replace(/\.js$/, `.${extension}`);
    return fetch(url, { redirect: "error" }).then(response => {
      if (!response.ok) throw new Error("Activity preview unavailable");
      return response.blob();
    });
  }

  function makeCompositor(onLost, onRestored) {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, preserveDrawingBuffer: true });
    if (!gl) return null;
    let active = false, lastFrameTime = -1;
    function setup() {
      lastFrameTime = -1;
      const program = gl.createProgram();
      const shaders = [
        [gl.VERTEX_SHADER, `
          attribute vec2 position;
          varying vec2 uv;
          void main() {
            gl_Position = vec4(position, 0.0, 1.0);
            uv = vec2(position.x + 1.0, 1.0 - position.y) * 0.5;
          }`],
        [gl.FRAGMENT_SHADER, `
          precision highp float;
          uniform sampler2D movie;
          varying vec2 uv;
          void main() {
            // The source puts premultiplied color beside a smaller opacity plane.
            vec2 size = vec2(${packedWidth}.0, ${crop.height}.0);
            vec2 colorPixel = vec2(0.5) + uv * vec2(${crop.width - 1}.0, ${crop.height - 1}.0);
            vec2 alphaPixel = vec2(${crop.width + 0.5}, 0.5) + uv * vec2(${crop.width / 2 - 1}.0, ${crop.height / 2 - 1}.0);
            vec3 color = texture2D(movie, colorPixel / size).rgb;
            float alpha = texture2D(movie, alphaPixel / size).g;
            gl_FragColor = vec4(min(color, vec3(alpha)), alpha);
          }`],
      ];
      for (const [type, source] of shaders) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, "position");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      for (const dimension of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
        gl.texParameteri(gl.TEXTURE_2D, dimension, gl.CLAMP_TO_EDGE);
      for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
        gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, packedWidth, crop.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      if (canvas.width > 0 && canvas.height > 0) gl.viewport(0, 0, canvas.width, canvas.height);
      return true;
    }
    active = setup();
    if (!active) return null;
    canvas.addEventListener?.("webglcontextlost", event => { event.preventDefault();active = false;onLost?.(); });
    canvas.addEventListener?.("webglcontextrestored", () => { active = setup();if (active) onRestored?.(); });

    return (video, width, height) => {
      if (!active || gl.isContextLost()) return undefined;
      if (video.videoWidth !== packedWidth || video.videoHeight !== crop.height) return null;
      const w = Math.min(crop.width, Math.max(1, Math.round(width)));
      const h = Math.min(crop.height, Math.max(1, Math.round(height)));
      let resized = false;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
        resized = true;
      }
      const frameTime = Number.isFinite(video.currentTime) ? video.currentTime : -1;
      if (!resized && frameTime >= 0 && frameTime === lastFrameTime) return canvas;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      lastFrameTime = frameTime;
      return canvas;
    };
  }

  globalThis[pitStop ? "ccdxToolPitStop" : "ccdxToolRobot"] = (context, ready) => {
    let poster, posterLoading = false, clip, objectUrl = null, compose, loading = false, moving = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.addEventListener("loadeddata", ready);
    function loadPoster() {
      if (poster || posterLoading) return;
      posterLoading = true;
      void asset("webp").then(blob => createImageBitmap(blob)).then(image => {
        poster = image;
        posterLoading = false;
        ready();
      }).catch(() => { posterLoading = false; });
    }
    loadPoster();

    const draw = (_style, { time, width, height, dpr }) => {
      const scale = Math.min(width / sceneWidth, height / sceneHeight);
      const w = crop.width * scale, h = crop.height * scale;
      const x = (width - sceneWidth * scale) / 2 + crop.x * scale;
      const y = (height - sceneHeight * scale) / 2 + crop.y * scale;
      let frame = poster;
      if (time > 0 && compose && video.readyState >= 2 && !video.error) {
        const composed = compose(video, w * dpr, h * dpr);
        if (composed) frame = composed;
        else { if (composed === null) compose = null;video.pause(); }
      }
      if (!frame) return;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.drawImage(frame, x, y, w, h);
    };

    function play() {
      if (!moving || !clip || !compose) return;
      if (!video.src) {
        objectUrl = URL.createObjectURL(clip);
        video.src = objectUrl;
      }
      void video.play().catch(() => {});
    }
    globalThis.addEventListener?.("pagehide", () => {
      video.pause();
      if (objectUrl) {
        video.src = "";
        URL.revokeObjectURL?.(objectUrl);
        objectUrl = null;
      }
    });
    const ensureCompositor = () => (compose ||= makeCompositor(() => { video.pause(); }, () => { play();ready(); }));
    draw.setPlaying = value => {
      if (moving === value) return;
      moving = value;
      if (!moving) { video.pause();return; }
      if (!poster) loadPoster();
      if (!ensureCompositor()) return;
      if (clip) { play();return; }
      if (loading) return;
      loading = true;
      void asset("mp4").then(blob => { clip = blob;loading = false;play(); }).catch(() => { loading = false; });
    };
    return draw;
  };
})();
